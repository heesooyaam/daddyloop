import type { Store } from './store.js';
import {
  sameAgentProfile,
  type AgentProfile,
  type ReviewGroup,
  type Task,
  type WorkerSlot,
} from './types.js';

export function workerSlotProfiles(group: ReviewGroup) {
  return (group.workerSlots ?? [])
    .flatMap(({ number, profile }) => (profile ? [{ number, profile }] : []))
    .sort((a, b) => a.number - b.number);
}

export function workerTaskProfiles(tasks: Pick<Task, 'id' | 'state' | 'workerRequest'>[]) {
  return Object.fromEntries(
    tasks.flatMap(({ id, state, workerRequest }) =>
      state !== 'complete' && workerRequest?.profile ? [[id, workerRequest.profile] as const] : [],
    ),
  );
}

export function workerSlots(store: Store, group: ReviewGroup): WorkerSlot[] {
  const target = group.requestedWorkerLimit ?? group.workerLimit ?? 1;
  const saved: WorkerSlot[] =
    group.workerSlots ??
    (group.workerTasks ?? []).map((taskId, index) => ({ number: index + 1, taskId }));
  const occupied = saved.filter(
    (slot) =>
      slot.taskId && (store.getTask(slot.taskId).state !== 'complete' || store.busy(slot.taskId)),
  );
  const slots = Array.from({ length: target }, (_, index): WorkerSlot => {
    const number = index + 1;
    return (
      occupied.find((slot) => slot.number === number) ?? {
        number,
        profile: saved.find((slot) => slot.number === number)?.profile,
      }
    );
  });
  return slots.concat(occupied.filter((slot) => slot.number > target));
}

export function saveWorkerSlots(store: Store, group: ReviewGroup, slots: WorkerSlot[]) {
  group.workerSlots = slots.filter((slot) => slot.taskId || slot.profile);
  group.workerTasks = slots.flatMap((slot) => (slot.taskId ? [slot.taskId] : []));
  store.saveGroup(group);
}

export function workerPool(
  store: Store,
  group: ReviewGroup,
  jobs = store.activeJobs(),
  configuredLimit = 1,
) {
  const slots = workerSlots(store, group);
  const taskIds = slots.flatMap((slot) => (slot.taskId ? [slot.taskId] : []));
  const limit = group.workerLimit ?? 1;
  const target = group.requestedWorkerLimit ?? limit;
  return {
    limit,
    target,
    pending: limit !== target,
    occupied: taskIds.length,
    retiring: Math.max(0, taskIds.length - target),
    active: jobs.filter(
      (job) => job.groupId === group.id && job.role === 'author' && job.status === 'running',
    ).length,
    hostLimit: store.setting<number>('worker.maxAgents') ?? configuredLimit,
    taskIds,
    slots,
  };
}

/** Only the scheduler applies a resize. No cancellation, reassignment or workspace deletion. */
export function reconcileWorkerPools(store: Store, configuredLimit = 1) {
  for (const group of store.groups().filter((group) => group.orchestrated)) {
    const pool = workerPool(store, group, undefined, configuredLimit);
    const limit = Math.max(pool.target, pool.occupied);
    if (
      limit === group.workerLimit &&
      JSON.stringify(group.workerSlots) ===
        JSON.stringify(pool.slots.filter((slot) => slot.taskId || slot.profile))
    )
      continue;
    group.requestedWorkerLimit = pool.target;
    group.workerLimit = limit;
    store.transaction(() => {
      saveWorkerSlots(store, group, pool.slots);
      if (pool.target > pool.limit && pool.target > pool.hostLimit)
        store.setSetting('worker.maxAgents', Math.min(8, pool.target));
      if (limit !== pool.limit)
        store.event(group.id, 'daddy.pool_applied', {
          limit,
          target: pool.target,
          pending: limit !== pool.target,
        });
    });
  }
}

export function selectWorker(
  slots: WorkerSlot[],
  group: ReviewGroup,
  task: Task,
  defaultProfile: AgentProfile,
) {
  const current = slots.find((slot) => slot.taskId === task.id);
  if (current) return current;
  const limit = group.workerLimit ?? 1;
  const capacity = Math.min(limit, group.requestedWorkerLimit ?? limit);
  if (slots.filter((slot) => slot.taskId).length >= capacity) return;
  const request = task.workerRequest;
  const available = slots.filter(
    (slot) =>
      !slot.taskId && slot.number <= capacity && (!request?.slot || slot.number === request.slot),
  );
  const profile = request?.profile;
  return (
    (profile &&
      available.find((slot) => sameAgentProfile(slot.profile ?? defaultProfile, profile))) ??
    available[0]
  );
}

/** Can the proposed order finish with the current leases and explicit slot assignments? */
export function canRunPrerequisites(store: Store, group: ReviewGroup, task: Task) {
  if (task.ref.kind === 'ticket' || !task.dependsOn?.length) return true;
  const slots = workerSlots(store, group);
  if (!slots.some((s) => s.taskId === task.id)) return true;
  const capacity = group.requestedWorkerLimit ?? group.workerLimit ?? 1;
  const tasks = store.tasks(group.id).map((t) => (t.id === task.id ? task : t));
  const done = new Set(tasks.filter((t) => t.state === 'complete').map((t) => t.id));
  while (!done.has(task.id)) {
    const before = done.size;
    for (const t of tasks) {
      if (done.has(t.id) || t.dependsOn?.some((id) => !done.has(id))) continue;
      const owner = slots.some((s) => s.taskId === t.id);
      const free = slots.some(
        (s) =>
          s.number <= capacity &&
          (!s.taskId || done.has(s.taskId)) &&
          (!t.workerRequest?.slot || t.workerRequest.slot === s.number),
      );
      const waitingForMerge =
        t.ref.kind !== 'ticket' &&
        ['awaiting_checks', 'awaiting_plan_approval', 'awaiting_merge'].includes(t.state);
      if (owner || free || waitingForMerge) done.add(t.id);
    }
    if (before === done.size) return false;
  }
  return true;
}
