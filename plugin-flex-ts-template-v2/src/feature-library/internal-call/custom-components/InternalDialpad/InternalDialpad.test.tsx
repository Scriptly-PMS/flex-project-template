import { EventEmitter } from 'events';

import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { Theme } from '@twilio-paste/core/theme';

import InternalDialpad from './InternalDialpad';
import { makeInternalCall } from '../../helpers/internalCall';
import { StringTemplates } from '../../flex-hooks/strings';

// The shared flex-ui mock's Template renders a `source` prop; this component passes `code`.
jest.mock('@twilio/flex-ui', () => {
  const mockReact = jest.requireActual('react');
  return {
    ...jest.requireActual('../../../../../__mocks__/@twilio/flex-ui'),
    Template: ({ code }: { code: string }) => mockReact.createElement('span', null, code),
  };
});

jest.mock('../../helpers/internalCall', () => ({
  makeInternalCall: jest.fn(),
  makeInternalCallToQueue: jest.fn(),
}));

jest.mock('../../../../utils/logger', () => ({
  __esModule: true,
  default: { error: jest.fn() },
}));

const OFFLINE_ACTIVITY_SID = 'WAoffline';
const AVAILABLE_ACTIVITY_SID = 'WAavailable';
const MY_CONTACT_URI = 'client:me';

const worker = (sid: string, fullName: string, activitySid = AVAILABLE_ACTIVITY_SID) => ({
  worker_sid: sid,
  friendly_name: fullName.toLowerCase().replace(/ /g, '.'),
  worker_activity_sid: activitySid,
  activity_name: activitySid === OFFLINE_ACTIVITY_SID ? 'Offline' : 'Available',
  date_updated: '2026-12-02T00:00:00Z',
  workspace_sid: 'WS1',
  attributes: { full_name: fullName, contact_uri: `client:${sid}` },
});

const ahmed = worker('WK1', 'Ahmed Syed');
const annetta = worker('WK2', 'Annetta Walker-Russell');
const olivia = worker('WK3', 'Olivia Offline', OFFLINE_ACTIVITY_SID);
const everyone = [ahmed, annetta, olivia];

// Stands in for twilio-sync's InstantQuery: each search() is one request that emits
// 'searchResult' when the test answers it, in whatever order the test chooses.
class FakeInstantQuery extends EventEmitter {
  expression = '';

  search = jest.fn(async (expression: string) => {
    this.expression = expression;
    searches.push(this);
    return new Promise<void>((resolve) => {
      this.resolveSearch = resolve;
    });
  });

  resolveSearch: () => void = () => undefined;

  respond(workers: typeof everyone) {
    const items = Object.fromEntries(workers.map((w) => [w.worker_sid, w]));
    this.emit('searchResult', items);
    this.resolveSearch();
  }
}

let searches: FakeInstantQuery[] = [];

const manager = {
  workerClient: { attributes: { contact_uri: MY_CONTACT_URI } },
  serviceConfiguration: { taskrouter_offline_activity_sid: OFFLINE_ACTIVITY_SID },
  insightsClient: { instantQuery: jest.fn(async () => new FakeInstantQuery()) },
};

const flush = async () =>
  act(async () => {
    for (let i = 0; i < 5; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await Promise.resolve();
    }
  });

const advance = async (ms: number) => {
  act(() => {
    jest.advanceTimersByTime(ms);
  });
  await flush();
};

const respond = async (search: FakeInstantQuery, workers: typeof everyone) => {
  act(() => search.respond(workers));
  await flush();
};

const renderDialpad = () =>
  render(
    <Theme.Provider theme="default">
      <InternalDialpad manager={manager as any} />
    </Theme.Provider>,
  );
const agentInput = () => screen.getByLabelText(StringTemplates.SelectAgent, { selector: 'input' }) as HTMLInputElement;
const typeAgent = (value: string) => fireEvent.change(agentInput(), { target: { value } });
const listedAgents = () => screen.queryAllByRole('option').map((option) => option.textContent);

const openDropdown = async () => {
  fireEvent.keyDown(agentInput(), { key: 'ArrowDown' });
  await flush();
};

const lastSearch = () => searches[searches.length - 1];

describe('InternalDialpad agent search', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    searches = [];
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('loads every agent but the current one when the dropdown first opens, and hides offline agents', async () => {
    renderDialpad();

    await openDropdown();

    expect(searches).toHaveLength(1);
    expect(searches[0].expression).toBe(`data.attributes.contact_uri != "${MY_CONTACT_URI}"`);

    await respond(searches[0], everyone);

    expect(listedAgents()).toEqual(['Ahmed Syed', 'Annetta Walker-Russell']);
  });

  it('sends one search for the final text when the user types quickly', async () => {
    renderDialpad();
    await openDropdown();
    await respond(searches[0], everyone);

    typeAgent('A');
    await advance(50);
    typeAgent('Ah');
    await advance(50);
    typeAgent('Ahm');
    await advance(249);

    expect(searches).toHaveLength(1);

    await advance(1);

    expect(searches).toHaveLength(2);
    expect(lastSearch().expression).toContain('CONTAINS "Ahm"');
  });

  it('lists every agent again after a selected name is cleared in one step (select-all + delete)', async () => {
    renderDialpad();
    await openDropdown();
    await respond(searches[0], everyone);

    fireEvent.click(screen.getByText('Ahmed Syed'));
    expect(agentInput().value).toBe('Ahmed Syed');
    await advance(300);
    await respond(lastSearch(), [ahmed]);

    typeAgent('');
    await advance(300);
    await respond(lastSearch(), everyone);
    await openDropdown();

    expect(lastSearch().expression).toBe(`data.attributes.contact_uri != "${MY_CONTACT_URI}"`);
    expect(listedAgents()).toEqual(['Ahmed Syed', 'Annetta Walker-Russell']);
  });

  it('lists every agent again after a selected name is erased with backspace, whatever order the answers arrive in', async () => {
    renderDialpad();
    await openDropdown();
    await respond(searches[0], everyone);

    fireEvent.click(screen.getByText('Ahmed Syed'));
    await advance(300);
    await respond(lastSearch(), [ahmed]);
    const searchesBeforeBackspace = searches.length;

    // Pause longer than the debounce between deletions, so every partial name sends its own search.
    const name = 'Ahmed Syed';
    for (let length = name.length - 1; length >= 0; length -= 1) {
      typeAgent(name.slice(0, length));
      // eslint-disable-next-line no-await-in-loop
      await advance(300);
    }

    // Answer the newest search first and the older ones after it, as a slow network can.
    const newSearches = searches.slice(searchesBeforeBackspace).reverse();
    expect(newSearches.length).toBeGreaterThan(1);
    for (const search of newSearches) {
      // eslint-disable-next-line no-await-in-loop
      await respond(search, search.expression.includes('CONTAINS') ? [ahmed] : everyone);
    }
    await openDropdown();

    expect(agentInput().value).toBe('');
    expect(listedAgents()).toEqual(['Ahmed Syed', 'Annetta Walker-Russell']);
  });

  it('ignores a slow answer to an older search', async () => {
    renderDialpad();
    await openDropdown();
    await respond(searches[0], everyone);

    typeAgent('Ahmed');
    await advance(300);
    const olderSearch = lastSearch();

    typeAgent('');
    await advance(300);
    const newerSearch = lastSearch();
    expect(newerSearch).not.toBe(olderSearch);

    await respond(newerSearch, everyone);
    await respond(olderSearch, [ahmed]);
    await openDropdown();

    expect(listedAgents()).toEqual(['Ahmed Syed', 'Annetta Walker-Russell']);
  });

  it('searches only for the typed text when the user types into a closed, empty box', async () => {
    renderDialpad();
    await openDropdown();
    await respond(searches[0], everyone);
    fireEvent.blur(agentInput());
    await flush();

    typeAgent('A');
    await flush();

    expect(searches).toHaveLength(1);

    await advance(300);

    expect(searches).toHaveLength(2);
    expect(lastSearch().expression).toContain('CONTAINS "A"');
  });

  it('searches again when the dropdown is reopened with an empty box', async () => {
    renderDialpad();
    await openDropdown();
    await respond(searches[0], everyone);

    fireEvent.blur(agentInput());
    await flush();
    await openDropdown();

    expect(searches).toHaveLength(2);
    expect(lastSearch().expression).toBe(`data.attributes.contact_uri != "${MY_CONTACT_URI}"`);
  });

  it('stops listening for search results when the dialpad closes', async () => {
    const consoleError = jest.spyOn(console, 'error');
    const { unmount } = renderDialpad();
    await openDropdown();
    const pendingSearch = searches[0];

    unmount();

    expect(pendingSearch.listenerCount('searchResult')).toBe(0);
    act(() => pendingSearch.respond(everyone));
    await flush();
    expect(consoleError).not.toHaveBeenCalled();
    consoleError.mockRestore();
  });

  it('can call the same agent again after their name is cleared and they are picked again', async () => {
    const { container } = renderDialpad();
    const callButton = () => container.querySelector('button[icon="Call"]') as HTMLButtonElement;
    await openDropdown();
    await respond(searches[0], everyone);

    fireEvent.click(screen.getByText('Ahmed Syed'));
    await advance(300);
    await respond(lastSearch(), [ahmed]);

    typeAgent('');
    await advance(300);
    await respond(lastSearch(), everyone);

    expect(callButton().disabled).toBe(true);

    await openDropdown();
    fireEvent.click(screen.getByText('Ahmed Syed'));
    await advance(300);

    expect(agentInput().value).toBe('Ahmed Syed');
    expect(callButton().disabled).toBe(false);

    fireEvent.click(callButton());

    expect(makeInternalCall).toHaveBeenCalledWith(manager, ahmed);
  });

  it('keeps the partial name in the box when the user edits a selected name', async () => {
    renderDialpad();
    await openDropdown();
    await respond(searches[0], everyone);

    fireEvent.click(screen.getByText('Ahmed Syed'));
    await advance(300);
    const searchesBeforeEdit = searches.length;
    typeAgent('Ahmed Sy');
    await advance(300);

    expect(agentInput().value).toBe('Ahmed Sy');
    // Resetting the combobox selection must not briefly clear the box and reload every agent.
    expect(searches.slice(searchesBeforeEdit).map((search) => search.expression)).toEqual([
      `data.attributes.contact_uri != "${MY_CONTACT_URI}" AND (data.attributes.full_name CONTAINS "Ahmed Sy" OR data.friendly_name CONTAINS "Ahmed Sy")`,
    ]);
  });

  it('enables the call button once an agent is selected and calls that agent', async () => {
    const { container } = renderDialpad();
    const callButton = () => container.querySelector('button[icon="Call"]') as HTMLButtonElement;
    await openDropdown();
    await respond(searches[0], everyone);

    expect(callButton().disabled).toBe(true);

    fireEvent.click(screen.getByText('Annetta Walker-Russell'));
    await advance(300);

    expect(callButton().disabled).toBe(false);

    fireEvent.click(callButton());

    expect(makeInternalCall).toHaveBeenCalledWith(manager, annetta);
  });
});
