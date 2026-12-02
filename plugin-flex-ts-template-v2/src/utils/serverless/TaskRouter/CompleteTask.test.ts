import * as Flex from '@twilio/flex-ui';

import {
  actionHook,
  CompleteTaskFailedNotification,
  describeForAgent,
  PendingAttributesNotSavedNotification,
  stringHook,
  StringTemplates,
} from './CompleteTask';
import TaskRouterService from './TaskRouterService';
import logger from '../../logger';

jest.mock('./TaskRouterService', () => ({
  __esModule: true,
  default: {
    updateTaskAttributes: jest.fn(),
    fetchFromLocalStorage: jest.fn(),
    serverlessDomain: 'serverless.example.com',
  },
}));

jest.mock('../../logger', () => ({
  __esModule: true,
  default: { error: jest.fn() },
}));

const mockUpdateTaskAttributes = TaskRouterService.updateTaskAttributes as jest.MockedFunction<
  typeof TaskRouterService.updateTaskAttributes
>;
const mockFetchFromLocalStorage = TaskRouterService.fetchFromLocalStorage as jest.MockedFunction<
  typeof TaskRouterService.fetchFromLocalStorage
>;
const mockLoggerError = logger.error as jest.MockedFunction<typeof logger.error>;

type Replacement = (payload: any, original: (payload: any) => Promise<void>) => Promise<void>;

const task = {
  taskSid: 'WT123',
  queueName: 'Pharmacy',
  queueSid: 'WQ123',
  taskChannelUniqueName: 'voice',
  attributes: { conference: { sid: 'CF123' } },
};

const flushPromises = async () => new Promise((resolve) => setTimeout(resolve, 0));

const setup = () => {
  const flex = {
    Actions: {
      replaceAction: jest.fn((_name: string, _handler: Replacement) => undefined),
    },
    Notifications: {
      registerNotification: jest.fn(),
      showNotification: jest.fn(),
      dismissNotificationById: jest.fn(),
    },
    NotificationType: { warning: 'warning', error: 'error' },
  };

  actionHook(flex as unknown as typeof Flex, {} as Flex.Manager);
  const replacement = flex.Actions.replaceAction.mock.calls[0][1];

  return { flex, replacement };
};

describe('utils/serverless/TaskRouter/CompleteTask', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockFetchFromLocalStorage.mockReturnValue({ conversations: { outcome: 'Resolved', content: 'note text' } });
  });

  it('should register both notifications without a timeout and replace CompleteTask', () => {
    const { flex } = setup();

    expect(flex.Notifications.registerNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        id: PendingAttributesNotSavedNotification,
        type: 'warning',
        content: StringTemplates.PendingAttributesNotSaved,
      }),
    );
    expect(flex.Notifications.registerNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        id: CompleteTaskFailedNotification,
        type: 'error',
        content: StringTemplates.CompleteTaskFailed,
      }),
    );
    for (const [notification] of flex.Notifications.registerNotification.mock.calls) {
      expect(notification.timeout).toBeUndefined();
    }
    expect(flex.Actions.replaceAction).toHaveBeenCalledWith('CompleteTask', expect.any(Function));
  });

  it('should save pending attributes and then complete the task', async () => {
    const { flex, replacement } = setup();
    mockUpdateTaskAttributes.mockResolvedValue(true);
    const original = jest.fn().mockResolvedValue(undefined);

    await replacement({ task }, original);

    expect(mockUpdateTaskAttributes).toHaveBeenCalledWith('WT123', {});
    expect(original).toHaveBeenCalledWith({ task });
    expect(mockUpdateTaskAttributes.mock.invocationCallOrder[0]).toBeLessThan(original.mock.invocationCallOrder[0]);
    expect(flex.Notifications.showNotification).not.toHaveBeenCalled();
    expect(mockLoggerError).not.toHaveBeenCalled();
  });

  it('should still complete the task when saving pending attributes fails', async () => {
    const { flex, replacement } = setup();
    mockUpdateTaskAttributes.mockRejectedValue({
      status: 400,
      message: 'Task attributes too large',
      twilioErrorCode: 20001,
    });
    const original = jest.fn().mockResolvedValue(undefined);

    await replacement({ task }, original);

    expect(original).toHaveBeenCalledWith({ task });
    expect(flex.Notifications.showNotification).toHaveBeenCalledWith(PendingAttributesNotSavedNotification, {
      details: expect.stringMatching(/^Task WT123 · .+ UTC · HTTP 400 · code 20001 · Task attributes too large$/),
    });
    expect(mockLoggerError).toHaveBeenCalledWith(
      expect.stringContaining('completing anyway'),
      expect.objectContaining({
        taskSid: 'WT123',
        queueName: 'Pharmacy',
        status: 400,
        twilioErrorCode: 20001,
        pendingKeys: ['conversations.outcome', 'conversations.content'],
        serverlessDomain: 'serverless.example.com',
        elapsedMs: expect.any(Number),
      }),
    );
  });

  it('should log and show sizes and field names but never the wrap-up values themselves', async () => {
    const { flex, replacement } = setup();
    mockUpdateTaskAttributes.mockRejectedValue(new TypeError('Failed to fetch'));

    await replacement({ task }, jest.fn().mockResolvedValue(undefined));

    const logged = JSON.stringify(mockLoggerError.mock.calls);
    expect(logged).not.toContain('note text');
    expect(logged).not.toContain('Resolved');
    expect(logged).toContain('Failed to fetch');
    expect(logged).toContain('TypeError');

    const shown = JSON.stringify(flex.Notifications.showNotification.mock.calls);
    expect(shown).not.toContain('note text');
    expect(shown).not.toContain('Resolved');
    expect(shown).toContain('TypeError · Failed to fetch');
  });

  it('should still complete the task when the save reports it did not succeed', async () => {
    const { flex, replacement } = setup();
    mockUpdateTaskAttributes.mockResolvedValue(false);
    const original = jest.fn().mockResolvedValue(undefined);

    await replacement({ task }, original);

    expect(original).toHaveBeenCalledWith({ task });
    expect(flex.Notifications.showNotification).toHaveBeenCalledWith(PendingAttributesNotSavedNotification, {
      details: expect.stringMatching(/^Task WT123 · .+ UTC · save reported failure$/),
    });
    expect(mockLoggerError).toHaveBeenCalledTimes(1);
  });

  it('should still complete the task when the diagnostics themselves throw', async () => {
    const { replacement } = setup();
    mockUpdateTaskAttributes.mockRejectedValue({ status: 500 });
    mockFetchFromLocalStorage.mockImplementation(() => {
      throw new SyntaxError('Unexpected token in JSON');
    });
    const original = jest.fn().mockResolvedValue(undefined);

    await replacement({ task }, original);

    expect(original).toHaveBeenCalledWith({ task });
  });

  it('should complete without saving when the payload has no task', async () => {
    const { replacement } = setup();
    const original = jest.fn().mockResolvedValue(undefined);

    await replacement({ sid: 'WR123' }, original);

    expect(mockUpdateTaskAttributes).not.toHaveBeenCalled();
    expect(original).toHaveBeenCalledWith({ sid: 'WR123' });
  });

  it('should replace an earlier warning rather than stack one per Complete click', async () => {
    const { flex, replacement } = setup();
    mockUpdateTaskAttributes.mockResolvedValue(false);

    await replacement({ task }, jest.fn().mockResolvedValue(undefined));
    await replacement({ task }, jest.fn().mockResolvedValue(undefined));

    expect(flex.Notifications.dismissNotificationById).toHaveBeenCalledTimes(2);
    expect(flex.Notifications.dismissNotificationById).toHaveBeenCalledWith(PendingAttributesNotSavedNotification);
    expect(flex.Notifications.dismissNotificationById.mock.invocationCallOrder[1]).toBeLessThan(
      flex.Notifications.showNotification.mock.invocationCallOrder[1],
    );
  });

  it('should still complete the task when showing the notification throws', async () => {
    const { flex, replacement } = setup();
    mockUpdateTaskAttributes.mockResolvedValue(false);
    flex.Notifications.showNotification.mockImplementation(() => {
      throw new Error('notification bar unavailable');
    });
    const original = jest.fn().mockResolvedValue(undefined);

    await replacement({ task }, original);

    expect(original).toHaveBeenCalledWith({ task });
  });

  it('should log which task failed and tell the agent when Flex refuses to complete it', async () => {
    const { flex, replacement } = setup();
    mockUpdateTaskAttributes.mockResolvedValue(true);
    const original = jest.fn().mockRejectedValue({ message: 'Reservation is not in wrapping state' });

    await replacement({ task }, original);
    await flushPromises();

    expect(mockLoggerError).toHaveBeenCalledWith(
      expect.stringContaining('CompleteTask failed'),
      expect.objectContaining({ taskSid: 'WT123', message: 'Reservation is not in wrapping state' }),
    );
    expect(flex.Notifications.showNotification).toHaveBeenCalledWith(CompleteTaskFailedNotification, {
      details: expect.stringMatching(/^Task WT123 · .+ UTC · Reservation is not in wrapping state$/),
    });
  });

  it('should provide an en-US template for each notification that shows its details', () => {
    const strings = stringHook()['en-US'];

    expect(strings[StringTemplates.PendingAttributesNotSaved]).toContain('{{details}}');
    expect(strings[StringTemplates.CompleteTaskFailed]).toContain('{{details}}');
  });

  describe('describeForAgent', () => {
    it('should name a non-JSON error body when the HTTP status was lost', () => {
      const details = describeForAgent('WT123', new SyntaxError('Unexpected token < in JSON at position 0'));

      expect(details).toMatch(/^Task WT123 · \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC · SyntaxError · Unexpected token/);
    });

    it('should cap a long error message', () => {
      const details = describeForAgent('WT123', { status: 500, message: 'x'.repeat(500) });

      expect(details).toContain(`${'x'.repeat(200)}…`);
      expect(details).not.toContain('x'.repeat(201));
    });

    it('should leave out parts the error does not have', () => {
      const details = describeForAgent(undefined, {});

      expect(details).toMatch(/^Task unknown · .+ UTC$/);
    });

    it('should show a plain string error and a non-string message', () => {
      expect(describeForAgent('WT1', 'boom')).toMatch(/ · boom$/);
      expect(describeForAgent('WT1', { status: 502, message: { detail: 'bad gateway' } })).toMatch(
        / · HTTP 502 · {"detail":"bad gateway"}$/,
      );
    });
  });
});
