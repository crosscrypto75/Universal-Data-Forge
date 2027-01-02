import { randomUUID } from 'node:crypto';
import { RetentionError } from './rights/service.mjs';
import { checkPlan } from './experiment-orchestrator/contract.mjs';
import { check, sha } from './dataset-library.mjs';
import { protectedEvaluationSets } from './blind-vault.mjs';
import { deviceEstimate, planResources } from './resource-planner/index.mjs';
import { createCampaign, estimateFromResourcePlan, planCampaign, toComparisonProtocol,
  toProvenanceRun, toUfdTrainingRequest, transition } from './experiment-planner/index.mjs';

export function experimentService({ library, training, ledger, quality }) {
  let queue = Promise.resolve();
  function serialized(operation) {
    const next = queue.then(operation);
    queue = next.catch(() => {});
    return next;
  }

  async function records() {
    const { entries } = await ledger.snapshot();
    const campaigns = new Map();
    for (const { body } of entries)
      if (body.kind === 'experiment-plan') campaigns.set(body.value.id, structuredClone(body.value));
    return campaigns;
  }
  async function stored(id) {
    const record = (await records()).get(id);
    check(record, 'Unknown experiment campaign');
    return record;
  }
  async function view(record) {
    return { ...record, authorizationStatus: await training.experimentRights(record.selection, record.binding.sha256, record.model) };
  }
  async function get(id) { return view(await stored(id)); }
  async function options() {
    const state = await library.state();
    return { datasets: Object.entries(state.splits).filter(([, plan]) => plan.lockedAt)
      .map(([key, plan]) => ({ folder: plan.folder ?? key.slice('folder:'.length),
        splitId: plan.id, version: plan.version })), models: await training.experimentModels(),
      strategies: ['grid', 'random', 'list', 'one-at-a-time'] };
  }

  function create(input) {
    return serialized(async () => {
      check(input && ['local', 'private-server'].includes(input.providerId) &&
        typeof input.device === 'string', 'Select a compute provider and exact device');
      check(['grid', 'random', 'list', 'one-at-a-time'].includes(input.strategy?.type), 'Select an implemented strategy');
      const { folder, splitId, datasetVersion, modelId, engine, revision, modelSha256, classes: selectedClasses } = input;
      const selection = { folder, splitId, datasetVersion, modelId, engine, revision,
        ...(modelSha256 === undefined ? {} : { modelSha256 }), ...(selectedClasses === undefined ? {} : { classes: selectedClasses }) };
      const context = await training.experimentContext(selection);
      const { model, source, binding, classes, family } = context;
      check(context.rights === 'allowed', 'Current dataset rights do not authorize a training plan');
      const qualityReport = await quality.report(source.folder);
      const { inventory, approvedResources } = await training.resourceAdvice({ providerId: input.providerId }, true);
      const capturedAt = new Date().toISOString();
      const inventoryId = sha(JSON.stringify([input.providerId, capturedAt, inventory]));
      const id = randomUUID();
      const splitIds = { train: source.splitId + '-train', validation: source.splitId + '-validation' };
      const datasetId = 'dataset-' + sha(source.folder).slice(0, 32);
      const validationMetric = family === 'language' ? 'token_accuracy' : 'accuracy';
      check(input.protocol === 'validation/v1', 'Choose the validation protocol');
      const manifest = {
        schemaVersion: 1, id, objective: input.objective, protocolVersion: '1',
        taskType: family === 'language' ? 'language-modeling' : 'image-classification',
        architectures: [{ id: model.engine, version: model.revision }],
        ...(model.sha256 ? { referenceModels: [{ id: model.id, sha256: model.sha256 }] } : {}),
        datasets: [{ id: datasetId, version: source.datasetVersion }],
        splits: binding.partitions.map(({ partition }) => ({ id: splitIds[partition], datasetId, role: partition })),
        validationSplitId: splitIds.validation,
        space: input.space, strategy: input.strategy, seeds: input.seeds,
        metrics: [{ id: validationMetric, unit: 'ratio', direction: 'higher', stage: 'validation' }],
        hardware: { ...input.hardware, devices: [input.device] }, budgets: input.budgets,
        stopping: input.stopping ?? [],
      };
      const digestFor = new Map(binding.partitions.map(({ partition, sha256 }) => [partition, sha256]));
      const estimateCache = new Map();
      let invalid;
      const plan = planCampaign({ manifest,
        sealed: (await protectedEvaluationSets(library)).map(({ digest }) => digest),
        splitAuthority: (splitId, role) => splitId === splitIds[role]
          ? { role, digest: digestFor.get(role), datasetVersion: source.datasetVersion } : null,
        ports: {
          rights: () => ({ decision: context.rights }),
          quality: () => ({ status: qualityReport.summary.errors ? 'failed' : 'passed' }),
          estimate: ({ config }) => {
            const key = JSON.stringify(config);
            if (!estimateCache.has(key)) {
              try {
                const body = toUfdTrainingRequest({ config, seed: 0 }, { engine: model.engine, family,
                  folder: source.folder, splitId: source.splitId, classes, device: input.device });
                const settings = context.validate(body.config);
                const estimates = planResources({ inventory, workload: context.workload(settings) });
                estimateCache.set(key, estimateFromResourcePlan(estimates, { device: input.device, deviceEstimate, inventoryId }));
              } catch (error) { invalid ??= error; }
            }
            return estimateCache.get(key);
          },
        },
      });
      if (invalid) throw invalid;
      const event = { at: capturedAt, actor: 'ufd-local-operator' };
      const campaign = transition(createCampaign(plan), 'planned', event);
      const value = { id, plan, manifest, campaign, selection, binding, model, authorization: context.receipt,
        inventory: { id: inventoryId, device: input.device, providerId: input.providerId, capturedAt,
          usableByTrainingManager: input.device === 'cpu' && approvedResources.some((resource) =>
            resource.device === 'cpu' && resource.engines?.some((engine) => engine.id === model.engine)) },
        comparison: toComparisonProtocol(manifest, plan),
        provenance: plan.experiments.map((experiment) => toProvenanceRun(experiment, plan)),
        execution: 'disabled' };
      const visible = await view(value);
      await ledger.append('experiment-plan', value);
      return visible;
    });
  }

  function approve(id, approval) {
    return serialized(async () => {
      const record = await stored(id);
      await view(record);
      check(record.campaign.state === 'planned' && approval?.confirmed === true &&
        approval.planFingerprint === record.plan.planFingerprint, 'Confirm the exact unapproved plan');
      const context = await training.experimentContext(record.selection);
      check(context.rights === 'allowed' && context.binding.sha256 === record.binding.sha256,
        'Current rights and the recorded dataset binding must agree');
      check(!(await quality.report(context.source.folder)).summary.errors, 'Dataset quality check failed');
      check(record.plan.experiments.some(({ state }) => state === 'planned'), 'No eligible experiments to approve');
      const campaign = transition(record.campaign, 'ready', {
        at: new Date().toISOString(), actor: 'ufd-local-operator', approves: approval.approves,
      });
      const value = { ...record, campaign, frozen: record.plan.planFingerprint, approvalRights: context.receipt };
      const visible = await view(value);
      await ledger.append('experiment-plan', value);
      return visible;
    });
  }
  function prepare(id, approval) {
    return serialized(async () => {
      const record = await stored(id);
      await view(record);
      check(record.campaign.state === 'ready' && record.frozen === record.plan.planFingerprint &&
        approval?.planFingerprint === record.frozen, 'Approve the exact plan before preparing a campaign');
      checkPlan(record.manifest, record.plan);
      if (record.orchestration) return view(record);
      const orchestration = { status: 'inactive', acceptedAt: new Date().toISOString(), planFingerprint: record.frozen,
        attempts: [], checkpoints: [], reconciliation: 'no-execution',
        reason: 'Reservations and physical isolation contracts are not qualified' };
      const value = { ...record, orchestration };
      const visible = await view(value);
      await ledger.append('experiment-plan', value);
      return visible;
    });
  }
  async function list() {
    const visible = [];
    for (const record of (await records()).values()) {
      try {
        const { id, manifest, campaign, frozen, authorizationStatus } = await view(record);
        visible.push({ id, objective: manifest.objective, state: campaign.state, frozen, authorizationStatus });
      } catch (error) { if (!(error instanceof RetentionError)) throw error; }
    }
    return visible;
  }
  return { options, get, create, approve, prepare, list };
}
