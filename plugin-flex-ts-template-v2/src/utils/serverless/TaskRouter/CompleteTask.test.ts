import * as Flex from '@twilio/flex-ui';

import { actionHook, PendingAttributesNotSavedNotification } from './CompleteTask';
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
    },
    NotificationType: { warning: 'warning' },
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

  it('should register the not-saved notification and replace CompleteTask', () => {
    const { flex } = setup();

    expect(flex.Notifications.registerNotification).toHaveBeenCalledWith(
      expect.objectContaining({ id: PendingAttributesNotSavedNotification, type: 'warning' }),
    );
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
    expect(flex.Notifications.showNotification).toHaveBeenCalledWith(PendingAttributesNotSavedNotification);
    expect(mockLoggerError).toHaveBeenCalledWith(
      expect.stringContaining('completing anyway'),
      expect.objectContaining({
        taskSid: 'WT123',
        queueName: 'Pharmacy',
        status: 400,
        twilioErrorCode: 20001,
        pendingKeys: ['conversations.outcome', 'conversations.content'],
        serverlessDomain: 'serverless.example.com',
      }),
    );
  });

  it('should log sizes and field names but never the wrap-up values themselves', async () => {
    const { replacement } = setup();
    mockUpdateTaskAttributes.mockRejectedValue(new TypeError('Failed to fetch'));

    await replacement({ task }, jest.fn().mockResolvedValue(undefined));

    const logged = JSON.stringify(mockLoggerError.mock.calls);
    expect(logged).not.toContain('note text');
    expect(logged).not.toContain('Resolved');
    expect(logged).toContain('Failed to fetch');
  });

  it('should still complete the task when the save reports it did not succeed', async () => {
    const { flex, replacement } = setup();
    mockUpdateTaskAttributes.mockResolvedValue(false);
    const original = jest.fn().mockResolvedValue(undefined);

    await replacement({ task }, original);

    expect(original).toHaveBeenCalledWith({ task });
    expect(flex.Notifications.showNotification).toHaveBeenCalledWith(PendingAttributesNotSavedNotification);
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

  it('should log which task failed when Flex refuses to complete it', async () => {
    const { replacement } = setup();
    mockUpdateTaskAttributes.mockResolvedValue(true);
    const original = jest.fn().mockRejectedValue({ message: 'Reservation is not in wrapping state' });

    await replacement({ task }, original);
    await flushPromises();

    expect(mockLoggerError).toHaveBeenCalledWith(
      expect.stringContaining('CompleteTask failed'),
      expect.objectContaining({ taskSid: 'WT123', message: 'Reservation is not in wrapping state' }),
    );
  });
});
