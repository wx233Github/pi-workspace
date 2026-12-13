import assert from 'node:assert/strict';
import { test } from 'vitest';
import { EventJournal } from '../src/event-journal.ts';

test('replay includes an event produced between snapshot and subscription', () => {
  const journal = new EventJournal(2);
  journal.append('snapshot state');
  const cursor = journal.cursor;
  journal.append('during handoff');
  journal.append('latest');
  assert.deepEqual(journal.replay(cursor), [
    { sequence: 2, value: 'during handoff' }, { sequence: 3, value: 'latest' },
  ]);
  assert.deepEqual(journal.replay(journal.cursor), []);
});

test('expired, impossible and pre-restart cursors require a snapshot', () => {
  const journal = new EventJournal(1);
  const expired = journal.cursor;
  journal.append('old');
  journal.append('new');
  assert.equal(journal.replay(expired), null);
  assert.equal(journal.replay({ ...journal.cursor, sequence: 3 }), null);
  assert.equal(new EventJournal(1).replay(journal.cursor), null);
});
