// Translates existing UFD structures into subjects. Read-only, and it imports no UFD service.

/** `row` is one entry of datasetLibrary(...).list(folder).records. */
export function subjectFromUfdRow(row, { recordedAt }) {
  const subject = {
    id: row.id,
    kind: 'original',
    ...(row.sha256 ? { sha256: row.sha256 } : {}),
    ...(row.license ? { licenseClaim: row.license } : {}),
    statements: [],
    evidence: [],
  };
  if (row.license)
    subject.evidence.push({
      id: 'ufd-license-claim',
      kind: 'license-claim',
      reference: row.license,
      recordedBy: { type: 'automated', id: `ufd:${row.source}` },
      recordedAt,
    });
  if (row.rights === 'private-use-only') {
    // The Local connector required the operator to confirm permission for private use.
    subject.evidence.push({
      id: 'ufd-private-use',
      kind: 'owner-attestation',
      reference: 'UFD local import private-use confirmation',
      recordedBy: { type: 'person', id: 'ufd-local-operator' },
      recordedAt,
    });
    subject.statements.push(
      { id: 'ufd-private-keep', uses: ['consult', 'retain'], effect: 'grant',
        evidence: ['ufd-private-use'] },
      { id: 'ufd-private-limits', uses: ['commercial', 'redistribute'], effect: 'deny' },
    );
  }
  // 'eligible' and 'pending' record no permission: the licence stays a claim to verify.
  return subject;
}

/**
 * Traceability from split plans and training runs. `plans` are the split plans of the dataset
 * state, `runs` training runs. Final test rows are left out: they did not train the model.
 */
export function lineageFromUfd({ plans = [], runs = [] }) {
  const subjects = plans.map((plan) => ({
    id: `ufd-split:${plan.id}`,
    kind: 'dataset',
    parents: plan.rows
      .filter((row) => row.partition === 'train' || row.partition === 'validation')
      .map((row) => row.id),
  }));
  for (const run of runs) {
    if (!run.artifact && !run.checkpoint) continue;
    subjects.push({
      id: `ufd-run:${run.id}`,
      kind: 'model',
      parents: run.splitId ? [`ufd-split:${run.splitId}`] : [],
      ...(run.artifact?.sha256 ? { sha256: run.artifact.sha256 } : {}),
    });
  }
  return subjects;
}
