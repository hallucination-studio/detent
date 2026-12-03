import type { SDKTaskNotificationMessage, SDKTaskProgressMessage, SDKTaskStartedMessage } from '@anthropic-ai/claude-agent-sdk';
import type { SubagentUpdate, TurnInput } from '@detent/core';

type TaskEvent = SDKTaskNotificationMessage | SDKTaskProgressMessage | SDKTaskStartedMessage;

// Notifications lack a task type. Correlate them with a known agent run or its spawning tool.
export class TaskProgress {
  private tasks = new Map<string, { run?: string; superseded: Set<string>; startedAt: number; state: SubagentUpdate }>();
  constructor(private publish: TurnInput['onSubagentUpdate']) {}

  update(event: TaskEvent, spawningTool?: string) {
    if (!this.publish) return;
    const previous = this.tasks.get(event.task_id);
    if (event.run_id && previous?.superseded.has(event.run_id)) return;
    const sameRun = !event.run_id || !previous?.run || event.run_id === previous.run;
    const last = sameRun ? previous?.state : undefined;
    const role = 'subagent_type' in event ? event.subagent_type : undefined;
    if (event.subtype === 'task_started' && event.task_type && event.task_type !== 'local_agent') return;
    if (!previous && !role && spawningTool !== 'Agent' && spawningTool !== 'Task' &&
      !(event.subtype === 'task_started' && event.task_type === 'local_agent')) return;
    if (last && last.status !== 'running' && event.subtype !== 'task_notification') return;
    const usage = 'usage' in event ? event.usage : undefined;
    const now = Date.now();
    const startedAt = sameRun && previous ? previous.startedAt : now - (usage?.duration_ms ?? 0);
    const state: SubagentUpdate = {
      id: event.task_id, toolUseId: event.tool_use_id ?? previous?.state.toolUseId,
      role: role ?? previous?.state.role ?? 'Agent',
      description: event.subtype === 'task_started' ? event.description : previous?.state.description ??
        (event.subtype === 'task_progress' ? event.description : ''),
      status: event.subtype === 'task_notification' ? event.status : 'running',
      steps: usage?.tool_uses ?? last?.steps ?? 0, elapsedMs: usage?.duration_ms ?? Math.max(last?.elapsedMs ?? 0, now - startedAt),
      summary: ('summary' in event && event.summary) || last?.summary,
      lastToolName: (event.subtype === 'task_progress' && event.last_tool_name) || last?.lastToolName,
    };
    const superseded = previous?.superseded ?? new Set<string>();
    if (!sameRun && previous?.run) superseded.add(previous.run);
    this.tasks.set(event.task_id, { run: event.run_id ?? previous?.run, superseded, startedAt, state });
    this.publish(state);
  }
}
