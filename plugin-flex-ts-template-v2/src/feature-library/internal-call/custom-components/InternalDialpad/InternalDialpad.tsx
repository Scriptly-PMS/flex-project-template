import React, { useEffect, useMemo, useRef, useState } from 'react';
import { IconButton, Manager, WorkerAttributes, Template, templates, IQueue } from '@twilio/flex-ui';
import { Box } from '@twilio-paste/core/box';
import { Combobox, useCombobox } from '@twilio-paste/core/combobox';
import { Flex } from '@twilio-paste/core/flex';
import { Stack } from '@twilio-paste/core/stack';
import { Tabs, TabList, Tab, TabPanels, TabPanel } from '@twilio-paste/core/tabs';
import { useUID } from '@twilio-paste/core/uid-library';
import debounce from 'lodash/debounce';

import { Worker as InstantQueryWorker } from '../../../../types/sync/InstantQuery';
import { isCallAgentEnabled, isCallQueueEnabled } from '../../config';
import { makeInternalCall, makeInternalCallToQueue } from '../../helpers/internalCall';
import { StringTemplates } from '../../flex-hooks/strings';
import logger from '../../../../utils/logger';

export interface OwnProps {
  manager: Manager;
}

type WorkerQuery = Awaited<ReturnType<Manager['insightsClient']['instantQuery']>>;

const InternalDialpad = (props: OwnProps) => {
  const [inputText, setInputText] = useState('');
  const [inputTextQueue, setInputTextQueue] = useState('');
  const [selectedWorker, setSelectedWorker] = useState(null as InstantQueryWorker | null);
  const [selectedQueue, setSelectedQueue] = useState(null as IQueue | null);
  const [workerList, setWorkerList] = useState([] as InstantQueryWorker[]);
  const [queueList, setQueueList] = useState([] as IQueue[]);
  const [initialQueueList, setInitialQueueList] = useState([] as IQueue[]);
  const { workspaceClient } = Manager.getInstance();
  // Set once the user first opens the agent dropdown, so the list isn't loaded before anyone needs it.
  const canLoadWorkers = useRef(false);
  // Each agent search gets a number, and only the newest one may set the list. Searches can be answered
  // out of order, and an older answer must not replace a newer one.
  const latestWorkerSearch = useRef(0);
  // Searches still waiting for an answer, so the dialpad can stop listening to them when it closes.
  const pendingWorkerQueries = useRef(new Set<WorkerQuery>());

  const {
    selectItem: agentComboboxSelectItem,
    setInputValue: agentComboboxSetInputValue,
    ...agentComboboxState
  } = useCombobox({
    items: workerList,
    inputValue: inputText,
    itemToString: (item) => (item ? item.attributes.full_name || item.friendly_name : ''),
    onInputValueChange: ({ inputValue }) => setInputText(inputValue as string),
    onIsOpenChange: ({ isOpen, inputValue }) => handleOpenChange(isOpen, inputValue),
    onSelectedItemChange: ({ selectedItem }) => setSelectedWorker(selectedItem || null),
  });

  const {
    selectItem: queueComboboxSelectItem,
    setInputValue: queueComboboxSetInputValue,
    ...queueComboboxState
  } = useCombobox({
    items: queueList,
    inputValue: inputTextQueue,
    itemToString: (item) => item?.name || '',
    onInputValueChange: ({ inputValue }) => setInputTextQueue(inputValue as string),
    onIsOpenChange: ({ isOpen }) => handleOpenChangeQueue(isOpen),
    onSelectedItemChange: ({ selectedItem }) => setSelectedQueue(selectedItem || null),
  });

  const setWorkers = async (query = '') => {
    if (!canLoadWorkers.current || !props.manager.workerClient) {
      return;
    }
    latestWorkerSearch.current += 1;
    const searchId = latestWorkerSearch.current;
    const { contact_uri: worker_contact_uri } = props.manager.workerClient.attributes as WorkerAttributes;
    const { taskrouter_offline_activity_sid } = props.manager.serviceConfiguration;

    const workerQuery = await props.manager.insightsClient.instantQuery('tr-worker');
    if (searchId !== latestWorkerSearch.current) {
      // A newer search started, or the dialpad closed, while this one was being set up.
      return;
    }
    pendingWorkerQueries.current.add(workerQuery);
    workerQuery.once('searchResult', (items: { [key: string]: InstantQueryWorker }) => {
      pendingWorkerQueries.current.delete(workerQuery);
      if (searchId !== latestWorkerSearch.current) {
        return;
      }
      const initialList = Object.keys(items).map((workerSid: string) => items[workerSid]);
      const availableList = initialList.filter(
        (worker) => worker.worker_activity_sid !== taskrouter_offline_activity_sid,
      );
      setWorkerList(availableList);
    });

    const appendQuery = ` AND ${query}`;

    workerQuery
      .search(`data.attributes.contact_uri != "${worker_contact_uri}"${query === '' ? '' : appendQuery}`)
      .catch((error) => {
        pendingWorkerQueries.current.delete(workerQuery);
        workerQuery.removeAllListeners('searchResult');
        logger.error('[internal-call] Agent search failed', error);
      });
  };

  // async function to retrieve the task queues from the tr sdk
  // this will trigger the useEffect for a initialQueueList update
  const setQueues = async () => {
    if (!workspaceClient) {
      return;
    }
    setInitialQueueList(
      Array.from(
        (
          await workspaceClient.fetchTaskQueues({
            Ordering: 'DateUpdated:desc',
          })
        ).values(),
      ).sort((a, b) => (a.name > b.name ? 1 : -1)) as unknown as Array<IQueue>,
    );
  };

  // One debounced function for the dialpad's lifetime. Creating it on every render meant it never waited
  // for typing to pause, so each keystroke sent its own search.
  const setWorkersRef = useRef(setWorkers);
  setWorkersRef.current = setWorkers;
  const handleWorkersListUpdate = useMemo(
    () =>
      debounce(
        (e: string) => {
          setWorkersRef.current(
            e ? `(data.attributes.full_name CONTAINS "${e}" OR data.friendly_name CONTAINS "${e}")` : '',
          );
        },
        250,
        { maxWait: 1000 },
      ),
    [],
  );

  const loadAllWorkers = () => {
    handleWorkersListUpdate.cancel();
    setWorkers();
  };

  const handleQueueListUpdate = () => {
    setQueueList(
      inputTextQueue
        ? initialQueueList.filter((item: IQueue) =>
            item.name.toLocaleLowerCase().startsWith(inputTextQueue.toLocaleLowerCase()),
          )
        : initialQueueList,
    );
  };

  useEffect(() => {
    const pendingQueries = pendingWorkerQueries.current;
    return () => {
      // Ignore any answer that arrives after the dialpad closes.
      latestWorkerSearch.current += 1;
      handleWorkersListUpdate.cancel();
      pendingQueries.forEach((query) => query.removeAllListeners('searchResult'));
      pendingQueries.clear();
    };
  }, []);

  useEffect(() => {
    handleQueueListUpdate();
  }, [initialQueueList]);

  useEffect(() => {
    if (inputText === '') {
      // The box was cleared: list every agent again now, not after the debounce.
      loadAllWorkers();
    } else {
      handleWorkersListUpdate(inputText);
    }

    if (selectedWorker && inputText !== selectedWorker.attributes.full_name) {
      setSelectedWorker(null);
      // Manually reset Paste combobox state to match our state. Otherwise picking the same agent again
      // isn't a change to the combobox, so it never reports the selection and the call button stays off.
      agentComboboxSelectItem(null as any);
      agentComboboxSetInputValue(inputText);
    }
  }, [inputText]);

  useEffect(() => {
    handleQueueListUpdate();

    if (selectedQueue && inputTextQueue !== selectedQueue.name) {
      setSelectedQueue(null);
      // Manually reset Paste combobox state to match our state.
      queueComboboxSelectItem(null as any);
      queueComboboxSetInputValue(inputTextQueue);
    }
  }, [inputTextQueue]);

  // Downshift passes the box's new value with the open change. inputText can still hold the value from
  // before the keystroke that opened the dropdown.
  const handleOpenChange = (isOpen?: boolean, boxText = inputText) => {
    if (isOpen !== true) {
      return;
    }
    canLoadWorkers.current = true;
    if (boxText === '') {
      // Search on every open with an empty box. The list may still hold an earlier search's results.
      loadAllWorkers();
    }
  };

  const handleOpenChangeQueue = (isOpen?: boolean) => {
    if (isOpen === true && inputTextQueue === '' && queueList.length === 0) {
      setQueues();
    }
  };

  const makeCallToAgent = () => {
    if (selectedWorker !== null) {
      const { manager } = props;

      makeInternalCall(manager, selectedWorker);
    }
  };

  const makeCallToQueue = () => {
    if (selectedQueue !== null) {
      const { manager } = props;
      makeInternalCallToQueue(manager, selectedQueue);
    }
  };

  const agentCallId = useUID();
  const queueCallId = useUID();
  const selectedId = isCallAgentEnabled() ? agentCallId : isCallQueueEnabled() ? queueCallId : agentCallId;

  return (
    <Box marginTop="space80" paddingBottom="space200" width="100%">
      <Tabs selectedId={selectedId} baseId="internal-call-tabs">
        <TabList aria-label="Internal call tabs">
          {isCallAgentEnabled() && (
            <Tab id={agentCallId}>
              <Template code={StringTemplates.CallAgent} />
            </Tab>
          )}
          {isCallQueueEnabled() && (
            <Tab id={queueCallId}>
              <Template code={StringTemplates.CallQueue} />
            </Tab>
          )}
        </TabList>
        <TabPanels>
          {isCallAgentEnabled() && (
            <TabPanel>
              <Stack orientation="vertical" spacing="space60">
                <Combobox
                  autocomplete
                  items={workerList}
                  labelText={templates[StringTemplates.SelectAgent]()}
                  optionTemplate={(item) => <>{item.attributes.full_name || item.friendly_name}</>}
                  state={{ ...agentComboboxState }}
                />
                <Flex hAlignContent="center">
                  <IconButton variant="primary" icon="Call" disabled={!selectedWorker} onClick={makeCallToAgent} />
                </Flex>
              </Stack>
            </TabPanel>
          )}
          {isCallQueueEnabled() && (
            <TabPanel>
              <Stack orientation="vertical" spacing="space60">
                <Combobox
                  autocomplete
                  items={queueList}
                  labelText={templates[StringTemplates.SelectQueue]()}
                  optionTemplate={(item) => <>{item.name}</>}
                  state={{ ...queueComboboxState }}
                />
                <Flex hAlignContent="center">
                  <IconButton variant="primary" icon="Call" disabled={!selectedQueue} onClick={makeCallToQueue} />
                </Flex>
              </Stack>
            </TabPanel>
          )}
        </TabPanels>
      </Tabs>
    </Box>
  );
};

export default InternalDialpad;
