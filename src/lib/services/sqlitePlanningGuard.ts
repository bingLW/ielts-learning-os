import type { Prisma } from '@prisma/client';

export class SqlitePlanningConflictError extends Error {
  constructor() {
    super('计划输入在预览后已变化，请刷新预览再确认');
    this.name = 'SqlitePlanningConflictError';
  }
}

export async function acquireSqlitePlanningWriteLock(tx: Prisma.TransactionClient): Promise<void> {
  // 同值 UPDATE 不改变业务数据，但会取得 SQLite RESERVED 写锁；后续跨连接只读重算因此看到稳定输入。
  await tx.userProfile.updateMany({ where: { id: 1 }, data: { id: 1 } });
}
