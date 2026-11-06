const assert = require('node:assert');
const path = require('node:path');
const vscode = require('vscode');

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function poll(fn, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  let lastObservation = 'none';
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    lastObservation = describeLast();
    await delay(200);
  }
  throw new Error(`Timed out waiting for ${label}; last observation: ${lastObservation}`);
}

let describeLast = () => 'none';

/**
 * Runs inside a real VS Code extension host. Asserts not just that a tab
 * exists, but that the schema and grid actually loaded, and that an external
 * writer can modify the database while the viewer is open.
 */
async function run() {
  const extension = vscode.extensions.getExtension('local.duckdb-viewer');
  assert.ok(extension, 'DuckDB Viewer extension should be discoverable');
  await extension.activate();

  const commands = await vscode.commands.getCommands(true);
  for (const id of [
    'duckdbViewer.openFile',
    'duckdbViewer.openWith',
    'duckdbViewer.releaseLock',
    'duckdbViewer.showDiagnostics',
  ]) {
    assert.ok(commands.includes(id), `command ${id} should be registered`);
  }
  console.log(
    '[electron-test] test control:',
    commands.includes('duckdbViewer.__testControl'),
    'env:',
    process.env.DUCKDB_VIEWER_TEST,
  );

  const fixture = process.env.DUCKDB_VIEWER_FIXTURE;
  assert.ok(fixture, 'DUCKDB_VIEWER_FIXTURE must be provided');
  const dbPath = path.resolve(fixture);
  await vscode.workspace.getConfiguration('duckdbViewer').update('pageSize', 10, vscode.ConfigurationTarget.Global);

  await vscode.commands.executeCommand('vscode.openWith', vscode.Uri.file(dbPath), 'duckdbViewer.database');

  const readSession = async () => {
    const sessions = await vscode.commands.executeCommand('duckdbViewer.__testControl', 'state');
    describeLast = () =>
      JSON.stringify(
        Array.isArray(sessions)
          ? sessions.map((candidate) => ({
              dbPath: candidate.dbPath,
              status: candidate.state?.status,
              busy: candidate.state?.busy,
              schemas: candidate.state?.schemas?.length ?? 0,
              rows: candidate.state?.rows?.length ?? 0,
              selected: candidate.state?.selected,
              columnLayout: candidate.state?.columnLayout,
              error: candidate.state?.error?.message,
              lock: candidate.state?.lock,
            }))
          : sessions,
      );
    return Array.isArray(sessions)
      ? sessions.find((candidate) => candidate.dbPath.toLowerCase() === dbPath.toLowerCase())
      : undefined;
  };

  const loaded = await poll(async () => {
    const session = await readSession();
    if (!session) return undefined;
    return session.state.status === 'ready' && session.state.rows.length > 0 && session.state.busy === false
      ? session
      : undefined;
  }, 20_000, 'the viewer to load a page');

  assert.strictEqual(loaded.state.busy, false, 'viewer should be idle after loading');
  assert.ok(loaded.state.selected, 'a table should be selected');

  const main = loaded.state.schemas.find((group) => group.name === 'main');
  assert.ok(main, 'schema "main" should be listed');
  const users = main.objects.find((object) => object.name === 'users');
  assert.ok(users, 'table "users" should be listed');
  assert.ok(
    users.columns.some((column) => column.name === 'name' && column.dataType === 'VARCHAR'),
    'column metadata should be loaded',
  );

  // Same path the schema tree uses when the user clicks a table.
  await vscode.commands.executeCommand('duckdbViewer.__testControl', 'select', {
    schema: 'main',
    name: 'users',
    kind: 'table',
  });

  const showingUsers = await poll(async () => {
    const session = await readSession();
    if (!session) return undefined;
    const state = session.state;
    return state.selected?.name === 'users' && state.rows.some((row) => row.cells.includes('alice')) && !state.busy
      ? session
      : undefined;
  }, 15_000, 'the users table to be displayed');

  const tab = vscode.window.tabGroups.all
    .flatMap((group) => group.tabs)
    .find((candidate) => candidate.input && candidate.input.viewType === 'duckdbViewer.database');
  assert.ok(tab, 'a duckdbViewer.database tab should be open');

  assert.ok(
    showingUsers.state.rows.some((row) => row.cells.includes('alice')),
    'the grid should contain fixture data',
  );

  const send = (message) => vscode.commands.executeCommand('duckdbViewer.__testControl', 'message', message);
  await send({ type: 'selectObject', schema: 'main', name: 'orders', kind: 'table' });
  await poll(async () => {
    const session = await readSession();
    return session?.state.selected?.name === 'orders' && !session.state.busy ? session : undefined;
  }, 15_000, 'orders to load');
  await send({ type: 'sort', column: 'order_id' });
  await send({ type: 'filter', column: 'order_id', op: 'gt', value: '0' });
  await send({ type: 'setColumnLayout', schema: 'main', name: 'orders', kind: 'table',
    layout: { version: 1, columns: { order_id: { width: 240, pinned: true } } } });
  // Page size is scoped to the disposable test profile so the fixture has a second page.
  const browsing = await poll(async () => {
    const session = await readSession();
    return session?.state.sort?.direction === 'asc' && session.state.filter && !session.state.busy
      ? session : undefined;
  }, 15_000, 'sorting and filtering to complete');
  assert.ok(browsing.state.hasMore, 'orders should have a second page');
  await send({ type: 'nextPage' });
  const beforeSwitch = await poll(async () => {
    const session = await readSession();
    return session?.state.pageIndex === 1 && !session.state.busy ? session : undefined;
  }, 15_000, 'the second page to load');

  const other = await vscode.workspace.openTextDocument({ content: 'Viewer switch regression test' });
  await vscode.window.showTextDocument(other, { preview: false });
  assert.ok(!tab.isActive, 'the database viewer should be hidden by a text editor');

  // Write through a second DuckDB instance in this process. If the viewer were
  // holding a lock at rest, this would fail with a LOCKED error.
  const { DuckDBInstance } = require(path.join(extension.extensionPath, 'node_modules', '@duckdb/node-api'));
  const writerInstance = await DuckDBInstance.create(dbPath);
  const writerConnection = await writerInstance.connect();
  try {
    await writerConnection.run(`insert into users (id, name) values (9001, 'written-while-open')`);
    await writerConnection.run('update orders set user_id = 9001');
  } finally {
    writerConnection.closeSync();
    writerInstance.closeSync();
  }

  await vscode.commands.executeCommand('vscode.openWith', vscode.Uri.file(dbPath), 'duckdbViewer.database');
  await delay(500);
  assert.ok(tab.isActive, 'the same viewer tab should be active again');
  const afterSwitch = await readSession();
  assert.deepStrictEqual(afterSwitch.state, beforeSwitch.state,
    'returning should preserve selection, page, rows, sort, filter and column layout without adopting external writes');

  await vscode.commands.executeCommand('duckdbViewer.__testControl', 'refresh');
  const refreshedOrders = await poll(async () => {
    const session = await readSession();
    const column = session?.state.columns.findIndex((candidate) => candidate.name === 'user_id');
    return session && column >= 0 && !session.state.busy && session.state.rows.length > 0 &&
      session.state.rows.every((row) => row.cells[column] === '9001') ? session : undefined;
  }, 15_000, 'manual refresh to read the external update on the retained page');
  assert.strictEqual(refreshedOrders.state.banner, null, 'refresh should clear the external change banner');
  assert.strictEqual(refreshedOrders.state.error, null);

  await send({ type: 'selectObject', schema: 'main', name: 'users', kind: 'table' });
  await poll(async () => {
    const session = await readSession();
    return session?.state.selected?.name === 'users' && !session.state.busy ? session : undefined;
  }, 15_000, 'users to be selected before refresh');

  await vscode.commands.executeCommand('duckdbViewer.__testControl', 'refresh');

  const refreshed = await poll(async () => {
    const session = await readSession();
    if (!session) return undefined;
    return session.state.rows.some((row) => row.cells.includes('written-while-open')) && session.state.busy === false
      ? session
      : undefined;
  }, 15_000, 'the externally written row to appear');

  assert.strictEqual(refreshed.state.busy, false);
  assert.strictEqual(refreshed.state.error, null);

  // Column layout: save it for `users`, close the tab, reopen it, and make
  // sure the host restores the same layout from global state.
  await vscode.commands.executeCommand('duckdbViewer.__testControl', 'layout', {
    schema: 'main',
    name: 'users',
    kind: 'table',
    layout: {
      version: 1,
      columns: { id: { width: 240, pinned: true }, name: { hidden: true } },
    },
  });

  const laidOut = await poll(async () => {
    const session = await readSession();
    if (!session) return undefined;
    const layout = session.state.columnLayout;
    return (
      layout &&
      layout.columns.id?.width === 240 &&
      layout.columns.id?.pinned === true &&
      layout.columns.name?.hidden === true
    )
      ? session
      : undefined;
  }, 10_000, 'the column layout to be saved');
  assert.strictEqual(laidOut.state.busy, false);

  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  await poll(async () => !(await readSession()), 10_000, 'the closed session to be disposed');

  await vscode.commands.executeCommand('vscode.openWith', vscode.Uri.file(dbPath), 'duckdbViewer.database');
  await poll(async () => {
    const session = await readSession();
    return session && session.state.status === 'ready' ? session : undefined;
  }, 20_000, 'the reopened tab to load');

  // The viewer may auto-select another object first; re-open the same object
  // the layout was saved for, as a user would after reopening the tab.
  await vscode.commands.executeCommand('duckdbViewer.__testControl', 'select', {
    schema: 'main',
    name: 'users',
    kind: 'table',
  });
  const reopened = await poll(async () => {
    const session = await readSession();
    if (!session) return undefined;
    const layout = session.state.columnLayout;
    return (
      session.state.selected?.name === 'users' &&
      session.state.status === 'ready' &&
      session.state.rows.length > 0 &&
      session.state.busy === false &&
      layout &&
      layout.columns.id?.width === 240 &&
      layout.columns.id?.pinned === true &&
      layout.columns.name?.hidden === true
    )
      ? session
      : undefined;
  }, 20_000, 'the saved column layout to be restored after reopening the tab');
  assert.ok(reopened, 'column layout should survive closing and reopening the tab');
  assert.strictEqual(reopened.state.pageIndex, 0, 'reopening should initialize paging');
  assert.strictEqual(reopened.state.sort, null, 'reopening should initialize sorting');
  assert.strictEqual(reopened.state.filter, null, 'reopening should initialize filtering');

  // Leave the shared test profile with the default layout for the next run.
  // (VS Code keeps extension storage in memory during extension tests, so this
  // reset is mostly defensive; real restarts persist globalState on disk.)
  await vscode.commands.executeCommand('duckdbViewer.__testControl', 'layout', {
    schema: 'main',
    name: 'users',
    kind: 'table',
    layout: { version: 1, columns: {} },
  });

  await vscode.commands.executeCommand('duckdbViewer.releaseLock');
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');

  console.log('[electron-test] schema, grid, tab switching, hidden external write, refresh and reopen verified');
}

exports.run = run;
