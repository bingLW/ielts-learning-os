import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';

export async function createDiagnosticBaselineFixture(
  prisma: PrismaClient,
  options: { status?: 'FINAL' | 'PROVISIONAL' | 'ACTIVE_BASELINE'; confirmedAt?: Date; missingSkill?: string; active?: boolean; createdAt?: Date } = {},
) {
  const suffix = randomUUID();
  const occurredAt = options.createdAt ?? new Date();
  const blueprint = await prisma.diagnosticBlueprint.create({
    data: { code: `fixture-${suffix}`, version: '1.1', title: 'Synthetic baseline fixture' },
  });
  const session = await prisma.diagnosticSession.create({
    data: {
      status: 'COMPLETED',
      createdAt: occurredAt,
      completedAt: occurredAt,
      blueprintId: blueprint.id,
      goalSnapshotJson: JSON.stringify({ goals: ['IELTS'] }),
    },
  });
  const skills = ['LISTENING', 'READING', 'SPEAKING', 'WRITING'];
  for (const skill of skills) {
    for (let sequence = 1; sequence <= 2; sequence += 1) {
      const item = await prisma.diagnosticItem.create({
        data: {
          blueprintId: blueprint.id,
          itemCode: `${skill}-${suffix}-${sequence}`,
          skill,
          subskill: sequence === 1 ? 'primary_construct' : 'verification_construct',
          targetLevelMin: 'A2',
          targetLevelMax: 'B1',
          taskType: 'OPEN_TASK',
          sourceType: 'RUBRIC',
          prompt: 'Synthetic baseline fixture',
          rubricVersion: 'fixture.v1',
        },
      });
      const missing = options.missingSkill === skill;
      const evidence = missing ? null : await prisma.evidenceRecord.create({
        data: {
          skill,
          evidenceType: 'BASELINE',
          outputText: 'Synthetic independent response',
          score: 2,
          dimensionsJson: JSON.stringify({ accuracy: { score: 2, evidence: 'Synthetic evidence' } }),
          conditionJson: JSON.stringify({ sessionId: session.id, itemId: item.id }),
          createdAt: occurredAt,
          evidenceAnchor: item.itemCode,
          assistanceLevel: 'A0',
          assessorType: 'EXAM',
          confidence: 'MEDIUM',
        },
      });
      const attempt = await prisma.diagnosticAttempt.create({
        data: {
          sessionId: session.id,
          itemId: item.id,
          sequence,
          status: missing ? 'INVALID' : 'SCORED',
          responseText: 'Synthetic independent response',
          score: missing ? null : 2,
          maxScore: 2,
          confidence: 'MEDIUM',
          rubricVersion: 'fixture.v1',
          evidenceId: evidence?.id,
          submittedAt: occurredAt,
          createdAt: occurredAt,
        },
      });
      if (!missing) {
        await prisma.assessmentResult.create({
          data: {
            attemptId: attempt.id,
            skill,
            subskill: item.subskill,
            dimensionJson: JSON.stringify([{ criterion: item.subskill, score: 2, evidence: 'Synthetic evidence' }]),
            estimatedLevel: 'B1',
            confidence: 'MEDIUM',
            rubricVersion: 'fixture.v1',
            evidenceRefsJson: JSON.stringify([
              'Synthetic independent response', `item:${item.id}`, `attempt:${attempt.id}`, `evidence:${evidence!.id}`,
            ]),
            createdAt: occurredAt,
            assessorType: 'HUMAN',
          },
        });
      }
    }
    await prisma.skillProfileSnapshot.create({
      data: {
        sessionId: session.id,
        skill,
        estimatedLevel: options.missingSkill === skill ? null : 'B1',
        confidence: options.missingSkill === skill ? 'LOW' : 'MEDIUM',
        coverageJson: JSON.stringify({ ratio: options.missingSkill === skill ? 0 : 0.75 }),
        evidenceCount: options.missingSkill === skill ? 0 : 2,
        needsFollowUp: options.missingSkill === skill,
        createdAt: occurredAt,
      },
    });
  }
  const report = await prisma.placementReport.create({
    data: {
      sessionId: session.id,
      status: options.status ?? (options.active ? 'ACTIVE_BASELINE' : 'FINAL'),
      summary: 'Synthetic baseline fixture',
      confidence: options.missingSkill ? 'LOW' : 'MEDIUM',
      createdAt: occurredAt,
      confirmedAt: options.confirmedAt ?? (options.active ? new Date() : null),
      coverageJson: JSON.stringify(skills.map((skill) => ({
        skill,
        evidenceCount: options.missingSkill === skill ? 0 : 2,
        coverageRatio: options.missingSkill === skill ? 0 : 0.75,
      }))),
    },
  });
  return { sessionId: session.id, reportId: report.id };
}
