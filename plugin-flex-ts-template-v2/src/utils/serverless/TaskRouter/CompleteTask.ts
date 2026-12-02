import * as Flex from '@twilio/flex-ui';

import { FlexActionEvent, FlexAction } from '../../../types/feature-loader';
import TaskRouterService from './TaskRouterService';
import logger from '../../logger';

export const actionEvent = FlexActionEvent.replace;
export const actionName = FlexAction.CompleteTask;

export const PendingAttributesNotSavedNotification = 'PSPendingTaskAttributesNotSaved';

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

const describeError = (error: any) => ({
  status: error?.status,
  message: error?.message,
  twilioErrorCode: error?.twilioErrorCode,
});

export const actionHook = function updatePendingTaskAttributesAtCompleteTask(
  flex: typeof Flex,
  _manager: Flex.Manager,
) {
  flex.Notifications.registerNotification({
    id: PendingAttributesNotSavedNotification,
    type: flex.NotificationType.warning,
    content:
      "This task's wrap-up details (such as its disposition and notes) could not be saved, so they may be missing from its records.",
    timeout: 10000,
  });

  flex.Actions.replaceAction(`${actionName}`, async (payload, original) => {
    const task = payload.task;

    // Execute any pending task attribute updates. A failed save must not block completion: the pending
    // update survives a refresh, so the agent would be stuck in wrap-up for good. A later Complete retries it.
    if (task?.taskSid) {
      try {
        const saved = await TaskRouterService.updateTaskAttributes(task.taskSid, {});
        if (!saved) {
          logger.error(
            '[TaskRouterService] Pending task attributes were not saved before CompleteTask; completing anyway',
            describePendingUpdate(task.taskSid, task),
          );
          flex.Notifications.showNotification(PendingAttributesNotSavedNotification);
        }
      } catch (error: any) {
        logger.error(
          '[TaskRouterService] Saving pending task attributes failed before CompleteTask; completing anyway',
          {
            ...describePendingUpdate(task.taskSid, task),
            ...describeError(error),
          },
        );
        flex.Notifications.showNotification(PendingAttributesNotSavedNotification);
      }
    }

    // Carry on. Name the task if Flex refuses to complete it, rather than leave an anonymous unhandled rejection.
    Promise.resolve(original(payload)).catch((error: any) => {
      logger.error('[TaskRouterService] CompleteTask failed after pending task attributes were handled', {
        taskSid: task?.taskSid,
        queueName: task?.queueName,
        channel: task?.taskChannelUniqueName,
        ...describeError(error),
      });
    });
  });
};
