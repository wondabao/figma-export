const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { FigmaImporter } = require('../src/importer');

function importerFixture(teams) {
  const calls = [];
  const browser = {
    checkAuthStatus: async () => ({ authenticated: true, user: { draftsFolderId: 'drafts' } }),
  };
  const scanner = {
    discoverTeams: async () => [...teams],
    createTeam: async (name) => {
      calls.push(['team', name]);
      const team = { id: 'new-team', name };
      teams.push(team);
      return team;
    },
    fetchTeamFolders: async (id) => id === 'existing'
      ? [{ id: 'existing-project', name: 'Project' }]
      : [],
    createFolder: async (teamId, name) => {
      calls.push(['folder', teamId, name]);
      return { id: 'new-project', name };
    },
    fetchFolderFiles: async () => [],
  };
  const importer = new FigmaImporter(browser, scanner);
  importer.importSingleFile = async (file, dest) => {
    calls.push(['upload', file.id, dest.teamId, dest.folderId]);
    return { importedKey: file.id };
  };
  const run = (files, targetConfig = { mode: 'backup' }) =>
    importer.importFiles({ files, targetConfig, delayBetweenFilesMs: 0 });
  return { calls, scanner, run };
}

function design(id, team, extra = {}) {
  return {
    id, fileName: `${id}.fig`, title: id,
    suggestedTeam: team, suggestedFolder: 'Project', ...extra,
  };
}

test('restores separate teams, creates each missing destination once, and restores drafts', async () => {
  const { calls, run } = importerFixture([{ id: 'existing', name: 'Existing' }]);
  const result = await run([
    design('one', 'existing'),
    design('two', 'New'),
    design('three', 'New'),
    design('four', 'Drafts (个人草稿)', { restoreToDrafts: true }),
  ]);
  assert.equal(result.imported, 4);
  assert.deepEqual(calls, [
    ['upload', 'one', 'existing', 'existing-project'],
    ['team', 'New'],
    ['folder', 'new-team', 'Project'],
    ['upload', 'two', 'new-team', 'new-project'],
    ['upload', 'three', 'new-team', 'new-project'],
    ['upload', 'four', null, 'drafts'],
  ]);
});

test('uses the original team ID to resolve same-name teams and reports ambiguous or missing destinations', async () => {
  const { calls, run } = importerFixture([
    { id: 'other', name: 'Existing' }, { id: 'existing', name: 'Existing' },
  ]);
  const result = await run([
    design('ambiguous', 'Existing'),
    design('unassigned', ''),
    design('identified', 'Existing', { suggestedTeamId: 'existing' }),
  ]);
  assert.equal(result.failed, 2);
  assert.equal(result.imported, 1);
  assert.deepEqual(calls, [['upload', 'identified', 'existing', 'existing-project']]);
});

test('does not retry a failed team creation for every file and keeps processing other teams', async () => {
  const { calls, scanner, run } = importerFixture([{ id: 'existing', name: 'Existing' }]);
  scanner.createTeam = async (name) => {
    calls.push(['team', name]);
    throw new Error('creation unavailable');
  };
  const result = await run([
    design('first', 'New'),
    design('second', 'New'),
    design('third', 'Existing'),
  ]);
  assert.equal(result.failed, 2);
  assert.deepEqual(calls, [
    ['team', 'New'],
    ['upload', 'third', 'existing', 'existing-project'],
  ]);
});

test('keeps the original single-team directory mode', async () => {
  const { calls, run } = importerFixture([{ id: 'existing', name: 'Existing' }]);
  const result = await run([design('one', 'New')], {
    mode: 'structure', teamId: 'existing', teamName: 'Existing',
  });
  assert.equal(result.imported, 1);
  assert.deepEqual(calls, [['upload', 'one', 'existing', 'existing-project']]);
});

test('names a team, skips invitations, and chooses only the free Starter plan', async () => {
  const script = fs.readFileSync(path.join(__dirname, '../prototype/tauri/src-tauri/src/figma.js'), 'utf8');
  const choices = [];
  const element = {
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 30 }),
    getAttribute: () => null,
    closest: () => null,
    dispatchEvent: () => {},
  };
  class Input {
    valueText = '';
    get value() { return this.valueText; }
    set value(value) { this.valueText = value; }
  }
  const input = Object.assign(new Input(), element, { name: 'teamName', labels: [] });
  const button = (name) => ({ ...element, innerText: name, click: () => choices.push(name) });
  let inputs = [input];
  let buttons = [button('Create team')];
  const location = { origin: 'https://www.figma.com', pathname: '/files/create-team' };
  const context = vm.createContext({
    HTMLInputElement: Input,
    Event,
    PointerEvent: Event,
    MouseEvent: Event,
    getComputedStyle: () => ({ visibility: 'visible' }),
    location,
    window: { location },
    setTimeout: (callback) => callback(),
    document: {
      body: { innerText: 'Name your team' },
      querySelectorAll: (selector) => {
        if (selector.startsWith('input')) return inputs;
        if (selector.startsWith('button')) return buttons;
        return [];
      },
    },
  });
  const advance = vm.runInContext(`${script}; (args) => figmaAction('advanceTeamSetup', args)`, context);
  const name = 'Recovered team';
  const named = await advance({ name, step: 'start' });
  assert.equal(input.value, name);
  assert.equal(named.step, 'named');
  inputs = [];
  buttons = [button('Skip for now')];
  const skipped = await advance({ name, step: named.step });
  assert.equal(skipped.step, 'skipped');
  buttons = [button('Choose Professional')];
  assert.equal((await advance({ name, step: skipped.step })).step, 'skipped');
  buttons.push(button('Choose Starter'));
  assert.equal((await advance({ name, step: skipped.step })).step, 'starter');
  assert.deepEqual(choices, ['Create team', 'Skip for now', 'Choose Starter']);
});
