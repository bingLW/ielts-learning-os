/** 首次使用健康检查：只返回脱敏状态，不返回连接串、凭据或服务端路径。 */

import { constants } from 'node:fs';
import { access, readdir, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { PrismaClient } from '@prisma/client';
import { loadEngineConfig, type ProviderReason } from '@/lib/ai/config';
import { TZ_NAME } from '@/lib/constants';
import { isValidTimeZone } from '@/lib/date';
import { storageRoot } from '@/lib/storage';

export type FirstUseHealthStatus = 'PASS' | 'WARN' | 'BLOCK';

export interface FirstUseHealthCheck {
  code: 'DATABASE' | 'STORAGE' | 'TIMEZONE' | 'AI_PROVIDER' | 'BACKUP';
  label: string;
  status: FirstUseHealthStatus;
  detail: string;
}

export interface FirstUseHealthSnapshot {
  checkedAt: string;
  checks: FirstUseHealthCheck[];
}

const AI_REASON_LABEL: Record<ProviderReason, string> = {
  external_ready: '外部 AI 配置完整；本次仅检查配置，未发送真实请求',
  external_disabled: '外部 AI 未开启，当前使用内置模拟评分；开放任务不会用模拟结果定级',
  missing_api_key: '外部 AI 已开启但凭据不完整，当前回落到模拟模式；不会显示或保存密钥',
  missing_base_url: '外部 AI 已开启但服务地址无效，当前回落到模拟模式；不会显示服务地址',
};

async function checkBackup(): Promise<FirstUseHealthCheck> {
  const directory = process.env.IELTS_BACKUP_DIR?.trim() || resolve(process.cwd(), 'backups');
  try {
    const names = await readdir(directory);
    const bundles = names.filter((name) => /^dev-\d{8}-\d{6}\.tar$/.test(name));
    const complete = bundles.filter((name) => names.includes(`${name}.sha256`));
    if (complete.length === 0) {
      return {
        code: 'BACKUP',
        label: '备份状态',
        status: 'WARN',
        detail: '尚未发现带校验文件的完整备份；可继续设置，请尽快运行项目备份脚本',
      };
    }
    const latest = complete.sort((a, b) => b.localeCompare(a))[0];
    const info = await stat(join(directory, latest));
    return {
      code: 'BACKUP',
      label: '备份状态',
      status: 'PASS',
      detail: `发现完整备份文件对：${latest}（${info.mtime.toISOString()}）；本检查不替代恢复演练`,
    };
  } catch {
    return {
      code: 'BACKUP',
      label: '备份状态',
      status: 'WARN',
      detail: '无法读取备份目录；可继续设置，但正式使用前应确认备份可用',
    };
  }
}

export async function collectFirstUseHealth(db: PrismaClient): Promise<FirstUseHealthSnapshot> {
  const [database, timezone, ai] = await Promise.all([
    db.$queryRawUnsafe('SELECT 1 AS ok').then(
      () => ({
        code: 'DATABASE' as const,
        label: '数据库',
        status: 'PASS' as const,
        detail: '数据库连接与基本查询正常',
      }),
      () => ({
        code: 'DATABASE' as const,
        label: '数据库',
        status: 'BLOCK' as const,
        detail: '数据库连接失败，首次设置已阻断',
      }),
    ),
    db.userProfile.findUnique({ where: { id: 1 }, select: { timezone: true } }).then(
      (profile) => {
        if (profile && !isValidTimeZone(profile.timezone)) {
          return {
            code: 'TIMEZONE' as const,
            label: '时区',
            status: 'WARN' as const,
            detail: `已保存的时区不是有效 IANA 时区，业务日期暂回落到 ${TZ_NAME}；请在设置中修正`,
          };
        }
        const timeZone = profile?.timezone ?? TZ_NAME;
        return {
          code: 'TIMEZONE' as const,
          label: '时区',
          status: 'PASS' as const,
          detail: `业务日期使用有效 IANA 时区：${timeZone}`,
        };
      },
      () => ({
        code: 'TIMEZONE' as const,
        label: '时区',
        status: 'BLOCK' as const,
        detail: '无法读取时区配置，首次设置已阻断',
      }),
    ),
    loadEngineConfig(db).then(
      (config) => ({
        code: 'AI_PROVIDER' as const,
        label: 'AI Provider',
        status: config.providerMode === 'external' ? ('PASS' as const) : ('WARN' as const),
        detail: `${AI_REASON_LABEL[config.providerReason]}；当前模型配置：${config.modelConfig.label}`,
      }),
      () => ({
        code: 'AI_PROVIDER' as const,
        label: 'AI Provider',
        status: 'WARN' as const,
        detail: 'AI 配置读取失败；诊断会保持待评估并建议补测，不会泄露错误中的配置信息',
      }),
    ),
  ]);

  const storage = await access(storageRoot(), constants.W_OK | constants.X_OK).then(
    () => ({
      code: 'STORAGE' as const,
      label: '存储',
      status: 'PASS' as const,
      detail: '上传与录音存储目录可写',
    }),
    () => ({
      code: 'STORAGE' as const,
      label: '存储',
      status: 'BLOCK' as const,
      detail: '上传与录音存储目录不可写；录音诊断前必须修复',
    }),
  );
  const backup = await checkBackup();

  return {
    checkedAt: new Date().toISOString(),
    checks: [database, storage, timezone, ai, backup],
  };
}

export function parseFirstUseHealth(raw: string | null): FirstUseHealthSnapshot | null {
  if (!raw) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
    const candidate = value as { checkedAt?: unknown; checks?: unknown };
    if (typeof candidate.checkedAt !== 'string' || !Array.isArray(candidate.checks)) return null;
    const codes = new Set(['DATABASE', 'STORAGE', 'TIMEZONE', 'AI_PROVIDER', 'BACKUP']);
    const statuses = new Set(['PASS', 'WARN', 'BLOCK']);
    const checks: FirstUseHealthCheck[] = [];
    for (const row of candidate.checks) {
      if (typeof row !== 'object' || row === null || Array.isArray(row)) return null;
      const item = row as Record<string, unknown>;
      if (typeof item.code !== 'string' || !codes.has(item.code)
        || typeof item.label !== 'string' || typeof item.detail !== 'string'
        || typeof item.status !== 'string' || !statuses.has(item.status)) return null;
      checks.push({
        code: item.code as FirstUseHealthCheck['code'],
        label: item.label,
        status: item.status as FirstUseHealthStatus,
        detail: item.detail,
      });
    }
    return { checkedAt: candidate.checkedAt, checks };
  } catch {
    return null;
  }
}
