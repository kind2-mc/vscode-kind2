import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import type { Kind2 } from '../../Kind2';
import { examplesRoot, getKind2, LoadedFile, openLustreFile, sleep, waitFor } from './helpers';

// Long enough for an edit to have been parsed if the server parsed edits:
// the server waits 300 ms for typing to pause, and parsing abs.lus takes well under a second.
const longerThanAParse = 3_000;

const syntaxError = '\nnode broken( x : int ) returns ( y : int ; let y = ; tel\n';

function parseErrors(file: LoadedFile): vscode.Diagnostic[] {
  return vscode.languages.getDiagnostics(file.document.uri)
    .filter(d => d.severity === vscode.DiagnosticSeverity.Error);
}

async function append(file: LoadedFile, text: string): Promise<void> {
  const editor = await vscode.window.showTextDocument(file.document);
  const end = file.document.lineAt(file.document.lineCount - 1).range.end;
  assert.ok(await editor.edit(edit => edit.insert(end, text)), 'edit was not applied');
}

async function setParseOnSave(value: boolean | undefined): Promise<void> {
  await vscode.workspace.getConfiguration('kind2').update('parse_on_save', value, vscode.ConfigurationTarget.Global);
}

suite('kind2.parse_on_save', function () {
  let kind2: Kind2;
  let file: LoadedFile;
  let dir: string;
  let original: string;

  suiteSetup(async function () {
    this.timeout(60_000);
    kind2 = await getKind2();
    // The tests save the file, so they work on a copy.
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kind2-parse-on-save-'));
    const copy = path.join(dir, 'abs.lus');
    fs.copyFileSync(path.join(examplesRoot, 'abs.lus'), copy);
    original = fs.readFileSync(copy, 'utf8');
    file = await openLustreFile(kind2, copy);
  });

  teardown(async function () {
    this.timeout(30_000);
    // Put the original text back, saved, and wait for it to parse cleanly again.
    await setParseOnSave(undefined);
    const editor = await vscode.window.showTextDocument(file.document);
    const all = new vscode.Range(0, 0, file.document.lineCount, 0);
    await editor.edit(edit => edit.replace(all, original));
    await file.document.save();
    await waitFor(() => parseErrors(file).length === 0, 20_000, 100, 'the original text to parse cleanly');
  });

  suiteTeardown(async function () {
    await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('when on, an edit is only parsed once the file is saved', async function () {
    this.timeout(60_000);
    await setParseOnSave(true);
    await append(file, syntaxError);
    await sleep(longerThanAParse);
    assert.deepStrictEqual(parseErrors(file).map(d => d.message), [], 'the unsaved edit was parsed');

    await file.document.save();
    await waitFor(() => parseErrors(file).length > 0, 20_000, 100, 'the saved edit to be parsed');
  });

  test('when off, an edit is parsed without saving', async function () {
    this.timeout(60_000);
    await setParseOnSave(false);
    await append(file, syntaxError);
    await waitFor(() => parseErrors(file).length > 0, 20_000, 100, 'the edit to be parsed');
    assert.ok(file.document.isDirty, 'the file was saved');
  });
});
