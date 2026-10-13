import * as assert from 'assert';
import * as path from 'path';
import * as vscode from 'vscode';
import type { Kind2 } from '../../Kind2';
import type { Component } from '../../treeNode';
import { checkableNodes, examplesRoot, getKind2, LoadedFile, openLustreFile, sleep, waitFor, withTimeout } from './helpers';

// The server waits for a pause in typing (300 ms) before it re-parses, so
// anything observed sooner than that after an edit still predates the new parse.
const beforeReparse = 250;

async function codeLenses(file: LoadedFile): Promise<vscode.CodeLens[]> {
  return await vscode.commands.executeCommand<vscode.CodeLens[]>(
    'vscode.executeCodeLensProvider', file.document.uri
  ) ?? [];
}

async function insertAtTop(file: LoadedFile, text: string): Promise<void> {
  const editor = await vscode.window.showTextDocument(file.document);
  assert.ok(await editor.edit(edit => edit.insert(new vscode.Position(0, 0), text)), 'edit was not applied');
}

async function insertAtEnd(file: LoadedFile, text: string): Promise<void> {
  const editor = await vscode.window.showTextDocument(file.document);
  const end = file.document.lineAt(file.document.lineCount - 1).range.end;
  assert.ok(await editor.edit(edit => edit.insert(end, text)), 'edit was not applied');
}

async function revert(file: LoadedFile): Promise<void> {
  await vscode.window.showTextDocument(file.document);
  await vscode.commands.executeCommand('workbench.action.files.revert');
}

suite('Results are hidden while an edited file is re-parsed', function () {
  let kind2: Kind2;
  let file: LoadedFile;
  // The extension's own class: the test bundle has a separate copy of Kind2.
  let flagOwner: { invalidateResultsOnEdit: boolean };
  let line: number;
  // The flag's default in the extension, restored after the suite.
  let flagDefault: boolean;

  suiteSetup(async function () {
    this.timeout(60_000);
    kind2 = await getKind2();
    flagOwner = kind2.constructor as unknown as { invalidateResultsOnEdit: boolean };
    flagDefault = flagOwner.invalidateResultsOnEdit;
    flagOwner.invalidateResultsOnEdit = true;
    file = await openLustreFile(kind2, path.join(examplesRoot, 'abs.lus'));
    line = checkableNodes(file)[0].line;
  });

  teardown(async function () {
    flagOwner.invalidateResultsOnEdit = true;
    await revert(file);
    // Wait for the reverted text's components, so the next test starts from them.
    await waitFor(async () => (await codeLenses(file)).some(l => l.range.start.line === line),
      30_000, 100, 'code lenses after revert');
  });

  suiteTeardown(async function () {
    flagOwner.invalidateResultsOnEdit = flagDefault;
    await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
  });

  test('an edit hides code lenses and decorations until the new components arrive', async function () {
    this.timeout(60_000);
    assert.ok((await codeLenses(file)).some(l => l.range.start.line === line), 'no code lens before the edit');
    assert.ok(kind2.getAppliedDecorationsForTesting(file.uri).length > 0, 'no decorations before the edit');

    await insertAtTop(file, '\n\n');
    await waitFor(async () => (await codeLenses(file)).length === 0, beforeReparse, 10, 'code lenses to be hidden');
    assert.deepStrictEqual(kind2.getAppliedDecorationsForTesting(file.uri), [], 'decorations were not hidden');

    // The new parse brings them back, two lines down.
    await waitFor(async () => (await codeLenses(file)).some(l => l.range.start.line === line + 2),
      30_000, 100, 'code lenses on the shifted line');
    assert.ok(kind2.getAppliedDecorationsForTesting(file.uri).some(d => d.line === line + 2),
      'decorations did not come back on the shifted line');
  });

  test('results stay hidden while the file does not parse', async function () {
    this.timeout(60_000);
    await insertAtEnd(file, '\nnode broken( x : int ) returns ( y : int ; let y = ; tel\n');
    await waitFor(() => vscode.languages.getDiagnostics(file.document.uri)
      .some(d => d.severity === vscode.DiagnosticSeverity.Error), 30_000, 100, 'parse error diagnostic');
    assert.deepStrictEqual(await codeLenses(file), [], 'code lenses came back for a file that does not parse');
    assert.deepStrictEqual(kind2.getAppliedDecorationsForTesting(file.uri), [], 'decorations came back for a file that does not parse');
  });

  test('with the flag off, an edit leaves the old results in place', async function () {
    this.timeout(60_000);
    flagOwner.invalidateResultsOnEdit = false;
    await insertAtTop(file, '\n\n');
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.ok((await codeLenses(file)).some(l => l.range.start.line === line),
      'code lenses were hidden although the flag is off');
    assert.ok(kind2.getAppliedDecorationsForTesting(file.uri).length > 0,
      'decorations were hidden although the flag is off');
  });
});

// Fixtures whose checks run until cancelled.
const editDir = path.join(examplesRoot, 'edit');

suite('An edit stops the running checks it makes out of date', function () {
  let kind2: Kind2;
  let flagOwner: { cancelChecksOnEdit: boolean };
  let slow: LoadedFile;
  let includer: LoadedFile;
  let included: LoadedFile;
  const running: { component: Component, done: Promise<void> }[] = [];
  // The flag's default in the extension (off while solvers leak on cancel), restored after the suite.
  let flagDefault: boolean;

  function node(file: LoadedFile, name: string): Component {
    const component = file.components.find(c => c.name === name);
    assert.ok(component, `${name} not found in ${file.uri}`);
    return component;
  }

  // Starts a check and waits until Kind 2 has had time to start on it. The
  // promise of the check comes back wrapped: returned bare from an async
  // function, it would be awaited along with it.
  async function startCheck(component: Component): Promise<{ done: Promise<void> }> {
    const done = kind2.check(component);
    running.push({ component, done });
    await sleep(2_000);
    assert.ok(component.hasRunningAnalysis, `the check of ${component.name} ended on its own`);
    return { done };
  }

  async function assertStopsAfterEdit(component: Component, done: Promise<void>): Promise<void> {
    await withTimeout(done, 10_000, `the check of ${component.name} to stop`);
    assert.deepStrictEqual(component.state, ['stopped']);
  }

  suiteSetup(async function () {
    this.timeout(90_000);
    kind2 = await getKind2();
    flagOwner = kind2.constructor as unknown as { cancelChecksOnEdit: boolean };
    flagDefault = flagOwner.cancelChecksOnEdit;
    flagOwner.cancelChecksOnEdit = true;
    slow = await openLustreFile(kind2, path.join(editDir, 'slow.lus'));
    included = await openLustreFile(kind2, path.join(editDir, 'included.lus'));
    includer = await openLustreFile(kind2, path.join(editDir, 'includer.lus'));
  });

  teardown(async function () {
    this.timeout(30_000);
    flagOwner.cancelChecksOnEdit = true;
    // Stop whatever a failed test left running, then undo its edits.
    for (const { component, done } of running.splice(0)) {
      kind2.cancel(component);
      await withTimeout(done, 10_000, `the check of ${component.name} to stop in teardown`);
    }
    for (const file of [slow, included, includer]) {
      if (file.document.isDirty) {
        await revert(file);
      }
    }
  });

  suiteTeardown(async function () {
    flagOwner.cancelChecksOnEdit = flagDefault;
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  test('editing a file stops the checks of its components', async function () {
    this.timeout(30_000);
    const component = node(slow, 'SlowMain');
    const { done } = await startCheck(component);
    await insertAtTop(slow, '\n');
    await assertStopsAfterEdit(component, done);
  });

  test('editing an included file stops the checks of the files that include it', async function () {
    this.timeout(30_000);
    const component = node(includer, 'SlowIncluder');
    const { done } = await startCheck(component);
    await insertAtTop(included, '\n');
    await assertStopsAfterEdit(component, done);
  });

  test('editing a file leaves the checks of unrelated files running', async function () {
    this.timeout(30_000);
    const component = node(slow, 'SlowMain');
    await startCheck(component);
    await insertAtTop(included, '\n');
    await sleep(1_500);
    assert.ok(component.hasRunningAnalysis, 'the check of an unrelated file was stopped');
  });

  test('with the flag off, an edit leaves running checks alone', async function () {
    this.timeout(30_000);
    flagOwner.cancelChecksOnEdit = false;
    const component = node(slow, 'SlowMain');
    await startCheck(component);
    await insertAtTop(slow, '\n');
    await sleep(1_500);
    assert.ok(component.hasRunningAnalysis, 'the check was stopped although the flag is off');
  });
});
