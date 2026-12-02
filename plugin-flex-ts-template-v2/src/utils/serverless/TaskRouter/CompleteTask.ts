import * as Flex from '@twilio/flex-ui';

import { FlexActionEvent, FlexAction } from '../../../types/feature-loader';
import TaskRouterService from './TaskRouterService';
import logger from '../../logger';

export const actionEvent = FlexActionEvent.replace;
export const actionName = FlexAction.CompleteTask;

export const PendingAttributesNotSavedNotification = 'PSPendingTaskAttributesNotSaved';
export const CompleteTaskFailedNotification = 'PSCompleteTaskFailed';

export enum StringTemplates {
  PendingAttributesNotSaved = 'PSPendingTaskAttributesNotSavedNotification',
  CompleteTaskFailed = 'PSCompleteTaskFailedNotification',
}

export const stringHook = () => ({
  'en-US': {
    [StringTemplates.PendingAttributesNotSaved]:
      "This task's wrap-up details (such as its disposition and notes) could not be saved, so they may be missing from its records. If you report this, include a screenshot of this message. Details: {{details}}",
    [StringTemplates.CompleteTaskFailed]:
      'This task could not be completed. Try again. If it keeps failing, report it with a screenshot of this message. Details: {{details}}',
  },
});

const MAX_AGENT_MESSAGE_LENGTH = 200;

// Sizes and field names only: wrap-up notes are free text and may hold sensitive details.
const describePendingUpdate = (taskSid: string, task: any) => {
  let pendingKeys: string[] = [];
  let pendingBytes = 0;
  let taskAttributeBytes = 0;
  try {
    const pending = TaskRouterService.fetchFromLocalStorage(taskSid) || {};
    pendingKeys = Object.keys(pending).flatMap((key) =>
      pending[key] && typeof pending[key] === 'object'
        ? Object.keys(pending[key]).map((subKey) => `${key}.${subKey}`)
        : [key],
    );
    pendingBytes = JSON.stringify(pending).length;
    taskAttributeBytes = JSON.stringify(task?.attributes ?? {}).length;
  } catch (error) {
    // Diagnostics must never stop the task from completing.
  }
  return {
    taskSid,
    queueName: task?.queueName,
    queueSid: task?.queueSid,
    channel: task?.taskChannelUniqueName,
    pendingKeys,
    pendingBytes,
    taskAttributeBytes,
    serverlessDomain: TaskRouterService.serverlessDomain,
  };
};

// `name` tells a network failure (TypeError) or an unreadable error body (SyntaxError, which loses the HTTP
// status) apart from an error the serverless function reported.
const describeError = (error: any) => ({
  name: error?.name,
  status: error?.status,
  message: error?.message ?? (typeof error === 'string' ? error : undefined),
  twilioErrorCode: error?.twilioErrorCode,
});

// A one-line reference the agent can read out or screenshot, to match against the console log and the
// Twilio Console. It carries identifiers, codes and the error text only, never the pending wrap-up values.
export const describeForAgent = (taskSid: string | undefined, error?: any, fallback?: string) => {
  const parts = [`Task ${taskSid ?? 'unknown'}`, `${new Date().toISOString().slice(0, 19).replace('T', ' ')} UTC`];
  if (error === undefined) {
    if (fallback) parts.push(fallback);
    return parts.join(' · ');
  }

  const { name, status, message, twilioErrorCode } = describeError(error);
  if (status) parts.push(`HTTP ${status}`);
  if (twilioErrorCode) parts.push(`code ${twilioErrorCode}`);
  if (!status && name && name !== 'Error') parts.push(String(name));
  if (message !== undefined && message !== null && message !== '') {
    const text = typeof message === 'string' ? message : JSON.stringify(message);
    parts.push(text.length > MAX_AGENT_MESSAGE_LENGTH ? `${text.slice(0, MAX_AGENT_MESSAGE_LENGTH)}…` : text);
  }
  return parts.join(' · ');
};

export const actionHook = function updatePendingTaskAttributesAtCompleteTask(
  flex: typeof Flex,
  _manager: Flex.Manager,
) {
  // No timeout: the agent needs time to read the details or screenshot them, so these stay until dismissed.
  flex.Notifications.registerNotification({
    id: PendingAttributesNotSavedNotification,
    type: flex.NotificationType.warning,
    content: StringTemplates.PendingAttributesNotSaved,
    closeButton: true,
  });
  flex.Notifications.registerNotification({
    id: CompleteTaskFailedNotification,
    type: flex.NotificationType.error,
    content: StringTemplates.CompleteTaskFailed,
    closeButton: true,
  });

  // Telling the agent must never stop the task from completing. These toasts don't time out, so replace an
  // earlier one rather than stack a new one on every Complete click; its details are still in the console log.
  const notifyAgent = (notificationId: string, details: string) => {
    try {
      flex.Notifications.dismissNotificationById(notificationId);
      flex.Notifications.showNotification(notificationId, { details });
    } catch (error) {
      logger.error('[TaskRouterService] Could not show the agent a CompleteTask notification', {
        notificationId,
        ...describeError(error),
      });
    }
  };

  flex.Actions.replaceAction(`${actionName}`, async (payload, original) => {
    const task = payload.task;

    // Execute any pending task attribute updates. A failed save must not block completion: the pending
    // update survives a refresh, so the agent would be stuck in wrap-up for good. A later Complete retries it.
    if (task?.taskSid) {
      const startedAt = Date.now();
      try {
        const saved = await TaskRouterService.updateTaskAttributes(task.taskSid, {});
        if (!saved) {
          logger.error(
            '[TaskRouterService] Pending task attributes were not saved before CompleteTask; completing anyway',
            { ...describePendingUpdate(task.taskSid, task), elapsedMs: Date.now() - startedAt },
          );
          notifyAgent(
            PendingAttributesNotSavedNotification,
            describeForAgent(task.taskSid, undefined, 'save reported failure'),
          );
        }
      } catch (error: any) {
        logger.error(
          '[TaskRouterService] Saving pending task attributes failed before CompleteTask; completing anyway',
          {
            ...describePendingUpdate(task.taskSid, task),
            ...describeError(error),
            elapsedMs: Date.now() - startedAt,
          },
        );
        notifyAgent(PendingAttributesNotSavedNotification, describeForAgent(task.taskSid, error));
      }
    }

    // Carry on. If Flex refuses to complete the task, name it in the log and tell the agent why, rather than
    // leave an anonymous unhandled rejection and a task that silently stays in wrap-up.
    Promise.resolve(original(payload)).catch((error: any) => {
      logger.error('[TaskRouterService] CompleteTask failed after pending task attributes were handled', {
        taskSid: task?.taskSid,
        queueName: task?.queueName,
        channel: task?.taskChannelUniqueName,
        ...describeError(error),
      });
      notifyAgent(CompleteTaskFailedNotification, describeForAgent(task?.taskSid ?? payload?.sid, error));
    });
  });
};
