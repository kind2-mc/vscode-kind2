/*
 * Copyright (c) 2021, Board of Trustees of the University of Iowa All rights reserved.
 *
 * Licensed under the MIT License. See LICENSE in the project root for license information.
 */


import { CancellationToken, CancellationTokenSource, CodeLens, CodeLensProvider, DecorationOptions, Event, EventEmitter, ExtensionContext, Position, ProviderResult, Range, ShellExecution, Task, tasks, TaskScope, TextDocument, TextDocumentChangeEvent, TextEditorDecorationType, TreeDataProvider, TreeItem, TreeItemCollapsibleState, TreeView, Uri, window, MarkdownString, workspace } from "vscode";
import { BaseLanguageClient } from "vscode-languageclient";
import { Analysis, Component, File, Property, State, statePath, TreeNode, stateColor, Container } from "./treeNode";
// Web panel is not yet compatible with web version of Kind 2, so this import is commented out for now
import { WebPanel } from "./webviewPanel";

type AnalysisType = "check" | "minimalCutSet" | "realizability"; 

export class Kind2 implements TreeDataProvider<TreeNode>, CodeLensProvider {
  // Internal flag: hide a file's code lenses and gutter decorations as soon as
  // it is edited.
  public static invalidateDecorationsOnEdit = true;
  // Internal flag: an edit stops the running checks it makes out of date. 
  // This can be disabled in the event that Kind 2 is leaving stray processes when cancelled.
  public static cancelChecksOnEdit = true;

  private _fileMap: Map<String, Set<String>>;
  private _files: File[];
  private _runningChecks: Map<Component, CancellationTokenSource>;
  private readonly _treeDataChanged: EventEmitter<TreeNode | null | undefined>;
  private readonly _codeLensesChanged: EventEmitter<void>;
  private readonly _decorationTypeMap: Map<State, TextEditorDecorationType>;
  // Files edited since their components last arrived (as Uri.toString()); their code lenses and decorations are hidden.
  private readonly _staleUris = new Set<string>();
  // How many edits each file has had (as Uri.toString()), so a components response can tell whether the file changed while it was pending.
  private readonly _editCounts = new Map<string, number>();
  // The latest components request for each file (as Uri.toString()): only its response is applied.
  private readonly _componentRequests = new Map<string, number>();
  // The analysis request in flight for each node, keyed by file and node name (the
  // server's notifications carry only those, so they can't tell two runs of a node
  // apart). A new run of the node waits for it to settle.
  private readonly _analysisRequests = new Map<string, Promise<void>>();

  private getStateIconUri(state: State): Uri {
    const iconPath = statePath(state).split("/");
    return Uri.joinPath(this._context.extensionUri, ...iconPath);
  }

  constructor(private _context: ExtensionContext, private _client: BaseLanguageClient) {
    this._fileMap = new Map<String, Set<String>>();
    this._files = [];
    this._runningChecks = new Map<Component, CancellationTokenSource>();
    this._treeDataChanged = new EventEmitter<TreeNode | undefined | null>();
    this._codeLensesChanged = new EventEmitter<void>();
    this.onDidChangeTreeData = this._treeDataChanged.event;
    this.onDidChangeCodeLenses = this._codeLensesChanged.event;
    _context.subscriptions.push(workspace.onDidChangeTextDocument(event => this.invalidateDecorations(event)));
    this._decorationTypeMap = new Map<State, TextEditorDecorationType>([
      [ "pending",                window.createTextEditorDecorationType({ gutterIconPath: this.getStateIconUri("pending"),                backgroundColor: stateColor("pending") }) ],
      [ "running",                window.createTextEditorDecorationType({ gutterIconPath: this.getStateIconUri("running"),                backgroundColor: stateColor("running") }) ],
      [ "passed",                 window.createTextEditorDecorationType({ gutterIconPath: this.getStateIconUri("passed"),                 backgroundColor: stateColor("passed") }) ],
      [ "reachable",              window.createTextEditorDecorationType({ gutterIconPath: this.getStateIconUri("reachable"),              backgroundColor: stateColor("reachable") }) ],
      [ "conflicting",            window.createTextEditorDecorationType({ gutterIconPath: this.getStateIconUri("conflicting"),            backgroundColor: stateColor("conflicting") }) ],
      [ "failed",                 window.createTextEditorDecorationType({ gutterIconPath: this.getStateIconUri("failed"),                 backgroundColor: stateColor("failed") }) ],
      [ "unreachable",            window.createTextEditorDecorationType({ gutterIconPath: this.getStateIconUri("unreachable"),            backgroundColor: stateColor("unreachable") }) ],
      [ "stopped",                window.createTextEditorDecorationType({ gutterIconPath: this.getStateIconUri("stopped"),                backgroundColor: stateColor("stopped") }) ],
      [ "unknown",                window.createTextEditorDecorationType({ gutterIconPath: this.getStateIconUri("unknown"),                backgroundColor: stateColor("unknown") }) ],
      [ "errored",                window.createTextEditorDecorationType({ gutterIconPath: this.getStateIconUri("errored"),                backgroundColor: stateColor("errored") }) ],
      [ "realizable",             window.createTextEditorDecorationType({ gutterIconPath: this.getStateIconUri("realizable"),             backgroundColor: stateColor("realizable") }) ],
      [ "unrealizable",           window.createTextEditorDecorationType({ gutterIconPath: this.getStateIconUri("unrealizable"),           backgroundColor: stateColor("unrealizable") }) ],
      [ "contract realizable",    window.createTextEditorDecorationType({ gutterIconPath: this.getStateIconUri("contract realizable"),    backgroundColor: stateColor("contract realizable") }) ],
      [ "contract unrealizable",  window.createTextEditorDecorationType({ gutterIconPath: this.getStateIconUri("contract unrealizable"),  backgroundColor: stateColor("contract unrealizable") }) ],
      [ "type realizable",        window.createTextEditorDecorationType({ gutterIconPath: this.getStateIconUri("type realizable"),        backgroundColor: stateColor("type realizable") }) ],
      [ "type unrealizable",      window.createTextEditorDecorationType({ gutterIconPath: this.getStateIconUri("type unrealizable"),      backgroundColor: stateColor("type unrealizable") }) ],
      [ "inputs realizable",      window.createTextEditorDecorationType({ gutterIconPath: this.getStateIconUri("inputs realizable"),      backgroundColor: stateColor("inputs realizable") }) ],
      [ "inputs unrealizable",    window.createTextEditorDecorationType({ gutterIconPath: this.getStateIconUri("inputs unrealizable"),    backgroundColor: stateColor("inputs unrealizable") }) ],
      [ "ivc",                    window.createTextEditorDecorationType({ gutterIconPath: this.getStateIconUri("ivc"),                     backgroundColor: stateColor("ivc") }) ],
      [ "mcs property",           window.createTextEditorDecorationType({ gutterIconPath: this.getStateIconUri("mcs property"),            backgroundColor: stateColor("mcs property") }) ],
      [ "mcs cut",                window.createTextEditorDecorationType({ gutterIconPath: this.getStateIconUri("mcs cut"),                 backgroundColor: stateColor("mcs cut") }) ],
    ]);
  }

  // BaseLanguageClient's typings only expose single-params overloads, but
  // our custom JSON-RPC methods use positional parameters on the Java side.
  private sendKind2Request<R>(method: string, ...params: any[]): Promise<R> {
    return (this._client as any).sendRequest(method, ...params) as Promise<R>;
  }

  onDidChangeCodeLenses?: Event<void> | undefined;

  provideCodeLenses(document: TextDocument, _token: CancellationToken): ProviderResult<CodeLens[]> {
    let codeLenses: CodeLens[] = [];
    if (this._staleUris.has(document.uri.toString())) {
      return codeLenses;
    }
    let file = this._files.find(file => Uri.parse(file.uri).toString() === document.uri.toString());    if (file) {
      for (const component of file.components) {
        let range = new Range(component.line, 0, component.line, 0);
        if (component.state.length > 0 && component.state[0] === "running") {
          codeLenses.push(new CodeLens(range, { title: "Cancel", command: "kind2/cancel", arguments: [component] }));
          codeLenses.push(new CodeLens(range, { title: "Simulate", command: "kind2/interpret", arguments: [component, "[]"] }));
          codeLenses.push(new CodeLens(range, { title: "Raw Output", command: "kind2/raw", arguments: [component] }));
          codeLenses.push(new CodeLens(range, { title: "Show in Explorer", command: "kind2/reveal", arguments: [component] }));
        } else if (component.imported) {
          codeLenses.push(new CodeLens(range, { title: "Check Realizability", command: "kind2/realizability", arguments: [component] }));
          codeLenses.push(new CodeLens(range, { title: "Simulate", command: "kind2/interpret", arguments: [component, "[]"] }));
          codeLenses.push(new CodeLens(range, { title: "Show in Explorer", command: "kind2/reveal", arguments: [component] }));
        } else if (component.typeDecl) {
          codeLenses. push(new CodeLens(range, { title: "Check Realizability", command: "kind2/realizability", arguments: [component] }));
          codeLenses.push(new CodeLens(range, { title: "Show in Explorer", command: "kind2/reveal", arguments: [component] }));
        } else if (component.constDecl){
          codeLenses.push(new CodeLens(range, { title: "Check Properties", command: "kind2/check", arguments: [component] }));
          codeLenses.push(new CodeLens(range, { title: "Check Realizability", command: "kind2/realizability", arguments: [component] }));
          codeLenses.push(new CodeLens(range, { title: "Show in Explorer", command: "kind2/reveal", arguments: [component] }));
        } else if (component.paramDecl){
          codeLenses.push(new CodeLens(range, { title: "Check Realizability", command: "kind2/realizability", arguments: [component] }));
          codeLenses.push(new CodeLens(range, { title: "Show in Explorer", command: "kind2/reveal", arguments: [component] }));
        } else if (component.lemmaDecl) {
          codeLenses.push(new CodeLens(range, { title: "Check Properties", command: "kind2/check", arguments: [component] }));
          codeLenses.push(new CodeLens(range, { title: "Raw Output", command: "kind2/raw", arguments: [component] }));
          codeLenses.push(new CodeLens(range, { title: "Show in Explorer", command: "kind2/reveal", arguments: [component] }));
        } else {
          codeLenses.push(new CodeLens(range, { title: "Check Properties", command: "kind2/check", arguments: [component] }));
          codeLenses.push(new CodeLens(range, { title: "Check Minimal Cut Set", command: "kind2/minimalCutSet", arguments: [component] }));
          codeLenses.push(new CodeLens(range, { title: "Check Realizability", command: "kind2/realizability", arguments: [component] }));
          codeLenses.push(new CodeLens(range, { title: "Simulate", command: "kind2/interpret", arguments: [component, "[]"] }));
          codeLenses.push(new CodeLens(range, { title: "Raw Output", command: "kind2/raw", arguments: [component] }));
          codeLenses.push(new CodeLens(range, { title: "Show in Explorer", command: "kind2/reveal", arguments: [component] }));
        }
      }
    }
    return codeLenses;
  }

  public readonly onDidChangeTreeData: Event<TreeNode | null | undefined>;

  public changeTreeData(element: TreeNode) {
        this._treeDataChanged.fire(element);

  }
  private makeFileTreeItem(element: File): TreeItem {
    return new TreeItem(element.name, element.components.length === 0 ? TreeItemCollapsibleState.None : TreeItemCollapsibleState.Expanded);
  }
  private makeComponentTreeItem(element: Component): TreeItem {
    let item = new TreeItem(element.name, element.analyses.length === 0 ? TreeItemCollapsibleState.None : TreeItemCollapsibleState.Expanded);
      item.contextValue = element.state.length > 0 && element.state[0] === "running" ? "running" : "component";
      item.command = {
          command: "kind2/showSource",
          title: element.name,
          arguments: [element]
        };
      
      if (element.containsUnrealizable()) { // At least one unrealizable result causes component's icon to be an X
        item.iconPath = this.getStateIconUri("unrealizable");
      }
      else {
        item.iconPath = this.getStateIconUri(element.state[0]);
      }
      return item;
  }
  private makeAnalysisTreeItem(element: Analysis): TreeItem {
    let item: TreeItem;
    if (element.realizability === undefined) {
        let label = "Abstract: " + (element.abstract.length == 0 ? "none" : "[" + element.abstract.toString() + "]");
        label += " - Concrete: " + (element.concrete.length == 0 ? "none" : "[" + element.concrete.toString() + "]");
        let hasContents: boolean = element.properties.length !== 0 || element.hasIVC || element.hasMCS;
        item = new TreeItem(label,  hasContents ? TreeItemCollapsibleState.Expanded : TreeItemCollapsibleState.None);
        item.contextValue = "analysis";
        return item;
    } 
    else if(element.realizabilitySource === "contract") {
      switch (element.realizability) {
        case "realizable":
          item = new TreeItem(element.realizabilitySource, TreeItemCollapsibleState.None);
          item.iconPath = this.getStateIconUri("passed");
          return item;
        case "unrealizable":
          item = new TreeItem(element.realizabilitySource + ": conflicting set", TreeItemCollapsibleState.Collapsed);
          item.iconPath = this.getStateIconUri("failed");
          item.contextValue = "hasDeadlock";
          return item;
      }
    }
    else if (element.realizability === "realizable") {
      
      item = new TreeItem(element.realizabilitySource, TreeItemCollapsibleState.None);
      item.iconPath = this.getStateIconUri("passed");
      return item;
    }
    else {
      item = new TreeItem(element.realizabilitySource, TreeItemCollapsibleState.None);
      item.iconPath = this.getStateIconUri("failed");
      item.contextValue = "hasDeadlock";
      return item;
    }
  }
  public getTreeItem(element: TreeNode): TreeItem | Thenable<TreeItem> {
    console.log("Getting tree item for element " + " of type: " + element.constructor.name);
    let item: TreeItem;
    if (element instanceof File) {
      return this.makeFileTreeItem(element);
    }
    else if (element instanceof Component) {
      return this.makeComponentTreeItem(element);
    }
    else if (element instanceof Analysis) {
      return this.makeAnalysisTreeItem(element);
    }
    else if(element instanceof Property) {
      item = new TreeItem(element.name, TreeItemCollapsibleState.None);
      item.command = {
          command: "kind2/showSource",
          title: element.name,
          arguments: [element]
        };
      item.command = {
          command: "kind2/showSource",
          title: element.name,
          arguments: [element]
        };
      item.tooltip = element.expr ?? element.name;
      if (element.state == "failed" || element.state == "reachable") {
        item.contextValue = "hasTrace";
      }
      item.iconPath = this.getStateIconUri(element.state);
      return item;
    } else {
      // Item must be a container (IVC or MCS)
      if (!(element instanceof Container)){
        throw new Error("TreeNode is not a File, Component, Analysis, Property, or Container");
      }
      item = new TreeItem(element.name, TreeItemCollapsibleState.Collapsed);
      if (element.tag === "ivc_button"){
        item.command = {
          title: "Activate IVC " + element.value,
          command: "kind2/activateIVC",
          arguments: [element]
        }
        item.collapsibleState = TreeItemCollapsibleState.None;
        item.iconPath = element.icon;
      } else if (element.tag === "mcs_button"){
        item.command = {
          title: "Activate MCS " + element.value,
          command: "kind2/activateMCS",
          arguments: [element]
        }
        item.collapsibleState = TreeItemCollapsibleState.None;
        item.iconPath = element.icon;
      }
      return item;
    }
  }

  public getChildren(element?: TreeNode): ProviderResult<TreeNode[]> {
    if (element == undefined) {
      return this._files;
    }
    if (element instanceof File) {
      return element.components;
    }
    if (element instanceof Component) {
      return element.analyses;
    }
    if (element instanceof Analysis) {
      let children: TreeNode[] = [new Container(element, element.properties, "Properties", "properties")];
      if(element.hasIVC){
        let ivcContainer = new Container(element, [], "Merit Assignment", "ivc_container")
        let ivcChildren = element.ivcs.map(
          (value, index) => 
            new Container(
              ivcContainer, 
              [], 
              "IVC " + (index + 1), "ivc_button", 
              index,  
              Math.min(...value.map(p => p.line)), 
              element.parent.uri));
        if(element.must != undefined) ivcChildren.unshift(new Container(ivcContainer, [], "Must Set", "ivc_button", -1, Math.min(...element.must.map(p => p.line)), element.parent.uri));
        ivcContainer.children = ivcChildren;
        children.push(ivcContainer);
      } 
      if(element.hasMCS){
        let mcsContainer = new Container(element, [], "Blame Assignment", "mcs_container")
        let mcsChildren = element.mcss.map(
          (value, index) => 
            new Container(mcsContainer, 
              [], 
              "MCS " + (index + 1) + ": " + value[0].name, 
              "mcs_button", 
              index,  
              Math.min(...value.slice(1).map(p => p.line)), 
              element.parent.uri)
        );
        mcsContainer.children = mcsChildren;
        children.push(mcsContainer);
      }
      return children;
      
}
    if (element instanceof Container){
      return element.children;
    }
  
  }

  public getParent(element: TreeNode): ProviderResult<TreeNode> {
    return element.parent;
  }

  // Hides the code lenses and decorations of an edited file until its new components arrive,
  // and stops the checks the edit makes out of date.
  private invalidateDecorations(event: TextDocumentChangeEvent): void {
    if (event.contentChanges.length === 0) {
      return;
    }
    const uri = event.document.uri.toString();
    this._editCounts.set(uri, this.editCount(uri) + 1);
    // On every edit, not just the first: a check can be started from the tree view while results are hidden.
    if (Kind2.cancelChecksOnEdit) {
      this.cancelChecksAffectedBy(uri);
    }
    if (!Kind2.invalidateDecorationsOnEdit || this._staleUris.has(uri) || !this._files.some(f => Uri.parse(f.uri).toString() === uri)) {
      return;
    }
    this._staleUris.add(uri);
    this._codeLensesChanged.fire();
    this.updateDecorations();
  }

  private editCount(uri: string): number {
    return this._editCounts.get(Uri.parse(uri).toString()) ?? 0;
  }

  // Cancels the running checks of components in the given file, and of components
  // in files that include it, since their results describe the text from before the edit.
  // Each run is stopped here rather than when the server answers the cancellation:
  // results and completions it sent before then would otherwise still be applied.
  private cancelChecksAffectedBy(uri: string): void {
    const stopped: Component[] = [];
    for (const [component, tokenSource] of this._runningChecks) {
      const included = this._fileMap.get(component.uri) ?? new Set<String>();
      if (Uri.parse(component.uri).toString() === uri
          || Array.from(included).some(file => Uri.parse(file.toString()).toString() === uri)) {
        tokenSource.cancel();
        this._runningChecks.delete(component);
        component.analyses = [];
        component.state = ["stopped"];
        component.hasRunningAnalysis = false;
        stopped.push(component);
      }
    }
    if (stopped.length !== 0) {
      this.updateAllComponents(stopped);
    }
  }

  public updateDecorations(): void {
    let decorations = new Map<string, Map<State, DecorationOptions[]>>();
    for (const file of this._files) {
      decorations.set(file.uri, new Map<State, DecorationOptions[]>([["pending", []], ["running", []], ["passed", []], ["reachable", []],  ["failed", []], 
                                                                     ["unreachable", []], ["stopped", []], ["unknown", []], ["errored", []], ["realizable", []], 
                                                                     ["inputs realizable", []], ["contract realizable", []], ["type realizable", []], 
                                                                     ["unrealizable", []], ["inputs unrealizable", []], ["contract unrealizable", []], 
                                                                     ["type unrealizable", []], ["conflicting", []], ["ivc", []], ["mcs cut", []], ["mcs property", []]]));
    }
    for (const file of this._files) {
      for (const component of file.components) {
        for (const state of component.state) {
          if (state.startsWith("contract")) {
            decorations.get(component.uri)?.get(state)?.push({ range: new Range(new Position(component.contractLine, 0), (new Position(component.contractLine, 999))), hoverMessage: `${state}`  });
          }
          else if (state.startsWith("inputs")) {
            if (component.containsUnrealizable() && component.line === component.contractLine) { 
              decorations.get(component.uri)?.get("unrealizable")?.push({ range: new Range(new Position(component.line, 0), (new Position(component.line, 999))), hoverMessage: `${state}` });
            } else {
              decorations.get(component.uri)?.get(state)?.push({ range: new Range(new Position(component.line, 0), (new Position(component.line, 999))), hoverMessage: `${state}` });
            }
          }
          else {
            decorations.get(component.uri)?.get(state)?.push({ range: new Range(new Position(component.line, 0), (new Position(component.line, 999))), hoverMessage: `${state}` });
          }
        }
        let conflictingSet: Map<String, DecorationOptions> = new Map<string, DecorationOptions>();
        
        for (const property of component.properties) {
          if (decorations.has(property.uri) && (property.line != component.line) && (property.line != component.contractLine)) {
            let decorationOptions: DecorationOptions = { range: new Range(new Position(property.line, 0), (new Position(property.line, 100))), hoverMessage: `${property.state}` };
            if( property.state === "conflicting") {
              conflictingSet.set(property.name, decorationOptions);
            }
            decorations.get(property.uri)?.get(property.state)?.push(decorationOptions);
          }
        }
        for(const ivcProperty of component.ivcProperties) {
          if (decorations.has(ivcProperty.uri) && (ivcProperty.line != component.line) && (ivcProperty.line != component.contractLine)) {
            let col: number = ivcProperty.startCol === undefined ? 0 : ivcProperty.startCol;
            if (!ivcProperty.startCol && ivcProperty.startCol !== 0) { console.log("Undefined startCol for IVC property: " + ivcProperty.name); };
            
            let decorationOptions: DecorationOptions = { range: new Range(new Position(ivcProperty.line, col), (new Position(ivcProperty.line, 100))), hoverMessage: `${ivcProperty.state}` };
            decorations.get(ivcProperty.uri)?.get(ivcProperty.state)?.push(decorationOptions);
          }
        }
        for(const mcsProperty of component.mcsProperties) {
          if (decorations.has(mcsProperty.uri) && (mcsProperty.line != component.line) && (mcsProperty.line != component.contractLine)) {
            let msg: string = mcsProperty.state === "mcs property" ? "Cut property: " + mcsProperty.name : mcsProperty.name;
            let col: number = mcsProperty.startCol === undefined ? 0 : mcsProperty.startCol;
            if (!mcsProperty.startCol && mcsProperty.startCol !== 0) { console.log("Undefined startCol for MCS property: " + mcsProperty.name); };
            let decorationOptions: DecorationOptions = { range: new Range(new Position(mcsProperty.line, col), (new Position(mcsProperty.line, 100))), hoverMessage: `${msg}` };
            decorations.get(mcsProperty.uri)?.get(mcsProperty.state)?.push(decorationOptions);
          }
        }
        const keys = Array.from(conflictingSet.keys()).map(k => `*${k}*`);
        for(const [propertyName,propertyDecorationOptions] of conflictingSet.entries()) {
          let hover = `Conflicting set:\n[${keys.join(",&nbsp;&nbsp;")}]`;
          propertyDecorationOptions.hoverMessage = new MarkdownString(hover);
        }
      }
    }
    for (const uri of decorations.keys()) {
      if (this._staleUris.has(Uri.parse(uri).toString())) {
        for (const options of decorations.get(uri)!.values()) {
          options.length = 0;
        }
      }
      // Every editor showing the file, as it can be open in more than one editor group.
      for (const editor of window.visibleTextEditors.filter(editor => editor.document.uri.toString() === Uri.parse(uri).toString())) {
        for (const state of <State[]>["pending", "running", "passed", "reachable", "failed", "unreachable", "stopped", "unknown", "errored", "realizable", "unrealizable", "inputs realizable", "contract realizable",
                                      "inputs unrealizable", "contract unrealizable", "type realizable", "type unrealizable", "conflicting","ivc",
                                    "mcs cut", "mcs property"]) {
          editor.setDecorations(this._decorationTypeMap.get(state)!, decorations.get(uri)?.get(state)!);
        }
      }
    }
  }

  public getDefaultKind2Path(): string {
    return this._context.asAbsolutePath(process.platform === "win32" ? "kind2.exe" : "kind2");
  }

  public getDefaultZ3Path(): string {
    return this._context.asAbsolutePath(process.platform === "win32" ? "z3.exe" : "z3");
  }

  private updateFileNames(): void {
    for (let file of this._files) {
      let path = Uri.parse(file.uri).path.split("/");
      let name = path[path.length - 1];
      for (let other of this._files) {
        if (other !== file && other.name.endsWith(name)) {
          let otherPath = Uri.parse(other.uri).path.split("/");
          let i = path.length - 1, j = otherPath.length - 1;
          while (i > 0 && j > 0 && path[i] === otherPath[j]) {
            --i;
            --j;
          }
          // A path may be a postfix of another.
          if (i == 0) { --j; }
          else if (j == 0) { --i; }
          name = path.slice(i).join("/");
          let otherNewName = otherPath.slice(j).join("/");
          if (other.name.length < otherNewName.length) {
            other.name = otherNewName;
          }
        }
      }
      file.name = name;
    }
  }

  // parsedVersion: the version of the document the server parsed (protocol version 2), if known.
  public async updateComponents(uri: string, parsedVersion?: number | null): Promise<void> {
    // Do not cancel running checks here, since every incremental
    // update would cancel the check early
    const key = Uri.parse(uri).toString();
    // Only the latest request's response is applied: an older one coming back
    // later would replace newer components.
    const request = (this._componentRequests.get(key) ?? 0) + 1;
    this._componentRequests.set(key, request);
    // Without a parsed version, an edit made while the request is pending makes its response out of date.
    const editCount = this.editCount(uri);
    let getComponentsFailed = false;
    const components: any[] = await this.sendKind2Request("kind2/getComponents", uri).then(values => {
      return (values as string[]).map(value => JSON.parse(value));
    }).catch(reason => {
      window.showErrorMessage(reason.message);
      getComponentsFailed = true;
      return [];
    });
    if (getComponentsFailed || this._componentRequests.get(key) !== request) {
      // Leave the tree untouched on a transient failure, or for a newer request.
      return;
    }
    // Whether the components match the text in the editor.
    const current = parsedVersion != null
      ? parsedVersion === workspace.textDocuments.find(document => document.uri.toString() === key)?.version
      : this.editCount(uri) === editCount;
    // Remove this file, if we need to replace its components.
    let mainFile = this._files.find(f => f.uri === uri);
    let newFiles: File[] = [];
    if (components.length !== 0 && mainFile) {
      this._files = this._files.filter(f => f.uri !== uri);
      mainFile.components = []
      newFiles.push(mainFile);
    }
    // Components of older text (the file was edited since that parse) still
    // update the tree, but their code lenses and decorations stay hidden until
    // current ones arrive. Only new components make the file's results current
    // again. With none, as after a parse error, the old ones are kept, at lines
    // from before the edit.
    if (!current) {
      if (Kind2.invalidateDecorationsOnEdit) {
        this._staleUris.add(key);
      }
    } else if (components.length !== 0) {
      this._staleUris.delete(key);
    }
    // This is now a main file. Its dependencies are replaced only now, so an
    // edit to one of them while the request was pending still cancelled its checks.
    const fileSet = new Set<String>();
    this._fileMap.set(uri, fileSet);
    for (let component of components) {
      fileSet.add(component.file);
      // Only add components if this is the first time we see their files.
      if (this._files.find(f => f.uri === component.file) === undefined) {
        let file = newFiles.find(f => f.uri === component.file);
        if (!file) {
          // Check if any other file ends with the same name.
          let path = Uri.parse(component.file).path.split("/");
          let name = path[path.length - 1];
          file = new File(component.file, name);
          newFiles.push(file);
        }
        var contractStart = component.contractStartLine - 1;
        if (component.contractStartLine === undefined) {
          contractStart = component.startLine - 1;
        }
        var hasRefType = false;
        if (component.containsRefinementType !== undefined) {
          hasRefType = component.containsRefinementType === "true";
        }
        file.components.push(new Component(component.name, component.startLine - 1, contractStart, file, component.imported, hasRefType, component.kind));
      }
    }
    this._files = this._files.concat(newFiles);
    // Finally, remove files that no main file depends on.
    let values = new Set<String>();
    for (const value of this._fileMap.values()) {
      for (const uri of value) {
        values.add(uri);
      }
    }
    let toRemove = new Set<File>();
    for (const file of this._files) {
      if (!values.has(file.uri)) {
        toRemove.add(file);
      }
    }
    this._files = this._files.filter(f => !toRemove.has(f));
    // Finally, update file names.
    this.updateFileNames();
    this._treeDataChanged.fire(undefined);
    this._codeLensesChanged.fire();
    this.updateDecorations();
  }

  public async showSource(node: TreeNode | Container): Promise<void> {
    if (node instanceof Analysis) {
      return;
    }
    let range = new Range(node.line, 0, node.line, 0);
    await window.showTextDocument(Uri.parse(node.uri, true), { selection: range });
  }

  // Analysis launch is from one central method, the analysis 
  // launched is determined by the parameter 'analysisType'.
  public async startAnalysis(mainComponent: Component, analysisType: AnalysisType): Promise<void> {
    const key = mainComponent.uri + "\n" + mainComponent.name;
    // A run stopped by an edit is dropped locally right away, so the node can be
    // started again before the server has answered the cancellation. Wait for
    // that answer first: until then, the old run's notifications could be taken
    // for the new run's.
    let previous = this._analysisRequests.get(key);
    while (previous) {
      await previous;
      if (this._runningChecks.has(mainComponent)) {
        // Another start got in while this one was waiting.
        return;
      }
      previous = this._analysisRequests.get(key);
    }
    mainComponent.analyses = [];
    mainComponent.state = ["running"];
    this.updateAllComponents([mainComponent]);
    let tokenSource = new CancellationTokenSource();
    mainComponent.hasRunningAnalysis = true;
    this._runningChecks.set(mainComponent, tokenSource);
    // Whether this run is still the node's current one: an edit or a
    // completion notification may have ended it before the request settles.
    const isCurrent = () => this._runningChecks.get(mainComponent) === tokenSource;
    const request = this.sendKind2Request(`kind2/${analysisType}`, mainComponent.uri, mainComponent.name, mainComponent.kind, tokenSource.token).then(() => {
      if (isCurrent()) {
        this._runningChecks.delete(mainComponent);
        mainComponent.hasRunningAnalysis = false;
        this.updateAllComponents([mainComponent]);
      }
    }, reason => {
      // A run an edit already stopped is shown as stopped; its error, or the
      // server's answer to the cancellation, is about text that no longer exists.
      if (!isCurrent()) {
        return;
      }
      this._runningChecks.delete(mainComponent);
      mainComponent.analyses = [];
      if (reason.message.includes("cancelled")) {
        mainComponent.state = ["stopped"];
        console.log("Check has been cancelled for " + mainComponent + "(state:" + mainComponent.state + ")")
      } else {
        window.showErrorMessage(reason.message);
        mainComponent.state = ["errored"];
      }
      // A cancelled or failed analysis gets no completion notification to
      // refresh the node, which would keep its running icon.
      mainComponent.hasRunningAnalysis = false;
      this.updateAllComponents([mainComponent]);
    }).finally(() => {
      if (this._analysisRequests.get(key) === request) {
        this._analysisRequests.delete(key);
      }
    });
    this._analysisRequests.set(key, request);
    await request;
  }

  // This method is used to find a component by name in a set of files. 
  // It is used when the LSP sends an update about a running analysis, 
  // and we need to find the component that the update is about.
  private findComponentByName(name: string, fileSet: File[]): Component | undefined {
    let component: Component | undefined = undefined;
    let i = 0;
    while (component === undefined && i < fileSet.length) {
      component = fileSet[i].findComponent(name);
      ++i;
    }
    return component;
  }
  // This method is used to find a component by name in a specified file (uri).
  private findMainComponent(uri: string, name: string): Component {
    let mainFile = this._files.find(f => f.uri === uri);
    if (!mainFile) {
      throw new Error("Could not find file " + uri);
    }
    let mainComponent = mainFile.findComponent(name);
    if (!mainComponent) {
      throw new Error("Could not find component " + name + " in file " + uri);
    }
    return mainComponent;
  }
  public async minimalCutSet(mainComponent: Component): Promise<void> {
    return this.startAnalysis(mainComponent, "minimalCutSet");
  }

   public async check(mainComponent: Component): Promise<void> {
    return this.startAnalysis(mainComponent, "check");
  }

  public async realizability(mainComponent: Component): Promise<void> {
    return this.startAnalysis(mainComponent, "realizability");
  }
  // Handle a single update from the LSP about a running MCS analysis.
  public handleMinimalCutSet(uri: string, name: string, values: string[]){
    let mainComponent = this.findMainComponent(uri, name);
    if(!this._runningChecks.has(mainComponent)) return;
    let modifiedComponents: Component[] = [];
    modifiedComponents.push(mainComponent);

    let previousAnalyses = new Map<string, Analysis>();
    for (const analysis of mainComponent.analyses) {
      previousAnalyses.set(JSON.stringify({ abstract: analysis.abstract, concrete: analysis.concrete }), analysis);
    }

    let results: any[] = values.map(s => JSON.parse(s));
    let result: any = results[0];
      let component = mainComponent;
      component.analyses = [];
      
        let analysis: Analysis = new Analysis(["abstract"], ["concrete"], component);
        let previousAnalysis = previousAnalyses.get(JSON.stringify({ abstract: analysis.abstract, concrete: analysis.concrete }));
        let previousActiveMcs = previousAnalysis?.activeMCS;
        let previousActiveIvc = previousAnalysis?.activeIVC;
        
        //now handle IVC if present
        if (result.mcsAnalysis) {
          analysis.hasMCS = true;
          for(let mcs of result.mcsAnalysis){
            let mcsProperties: Property[]  = [];
            let cutProperty = new Property(mcs.property, mcs.line - 1, component.uri, analysis, mcs.column - 1);
            cutProperty.state = "mcs property";
            mcsProperties.push(cutProperty);
            for (const mcsNode of mcs.nodes) {
              for(const mcsElement of mcsNode.elements) {
                let mcsProperty = new Property(mcsElement.name, mcsElement.line - 1, component.uri, analysis, mcsElement.column - 1);
                mcsProperty.state = "mcs cut";
                mcsProperties.push(mcsProperty);
              }
            }
            analysis.addMCS(mcsProperties);
          }
        } else {
          console.log("Error: MCS analysis not found in response");
        }

        if (previousActiveMcs !== undefined && previousActiveMcs >= 0 && previousActiveMcs < analysis.mcss.length) {
          analysis.setActiveMCS(previousActiveMcs);
        }
        if (previousActiveIvc !== undefined) {
          if (previousActiveIvc === -1 && analysis.must !== undefined) {
            analysis.setActiveIVC(previousActiveIvc);
          } else if (previousActiveIvc >= 0 && previousActiveIvc < analysis.ivcs.length) {
            analysis.setActiveIVC(previousActiveIvc);
          }
        }
        
        component.analyses.push(analysis);
      
      if (component.analyses.length == 0) {
        component.state = ["passed"];
      }
      modifiedComponents.push(component);
    
    if (results.length == 0) {
      mainComponent.state = ["unknown"];
    }
    this.updateAllComponents(modifiedComponents);
  }

  public minimalCutSetComplete(uri: string, name: string){
    let mainComponent = this.findMainComponent(uri, name);
    // Ignore a completion that arrives after the run was cancelled.
    if(!this._runningChecks.has(mainComponent)) return;
    mainComponent.hasRunningAnalysis = false;
    this._runningChecks.delete(mainComponent);
    this.updateAllComponents([mainComponent]);
  }

  // Handle a single update from the LSP about a running check.
  public async handleCheck(uri: string, name: string, values: string[]) {
    let mainComponent = this.findMainComponent(uri, name);
    if(!this._runningChecks.has(mainComponent)) return;
    console.log("Main component is:" + mainComponent);
    let results: any[] = values.map(s => JSON.parse(s));
    console.log("Got new check results: " /*+ JSON.stringify(results).substring()*/);
    let modifiedComponents: Component[] = [];
    modifiedComponents.push(mainComponent);
    let previousAnalyses = new Map<string, Analysis>();
    for (const analysis of mainComponent.analyses) {
      previousAnalyses.set(JSON.stringify({ abstract: analysis.abstract, concrete: analysis.concrete }), analysis);
    }
    let files: File[] = [];
    let fileSet = this._fileMap.get(uri);
    if (!fileSet) {
      throw new Error("File map does not contain main file: " + uri);
    }
    for (const uri of fileSet) {
      let file = this._files.find(f => f.uri === uri);
      if (!file) {
        throw new Error("Could not find file " + uri);
      }
      files.push(file);
    }
      for (const nodeResult of results) {
        let component = this.findComponentByName(nodeResult.name, files);
         if (component === undefined) {
          console.log("Error: Could not find component " + nodeResult.name + " in any open file");
          continue;
        }
        component.analyses = [];
        for (const analysisResult of nodeResult.analyses) {
          let analysis: Analysis = new Analysis(analysisResult.abstract, analysisResult.concrete, component);
          let previousAnalysis = previousAnalyses.get(JSON.stringify({ abstract: analysisResult.abstract, concrete: analysisResult.concrete }));
          let previousActiveIvc = previousAnalysis?.activeIVC;
          let previousActiveMcs = previousAnalysis?.activeMCS;
          for (const propertyResult of analysisResult.properties) {
            // Filter out candidate properties
            if (propertyResult.isCandidate === "true") {
              continue
            }
            let property = new Property(propertyResult.name, propertyResult.line - 1, propertyResult.file, analysis,undefined, propertyResult.expr);
            switch (propertyResult.answer.value) {
              case "valid":   
                property.state = "passed";
                break;
              case "reachable":
                property.state = "reachable";
                break;
              case "falsifiable":
                property.state = "failed";
                break;
              case "unreachable":
                property.state = "unreachable";
                break;
              default:
                property.state = "unknown";
            }
            analysis.realizability = undefined;
            analysis.properties.push(property);
          }
          //now handle IVC if present
          if (analysisResult.ivcAnalysis) {
            for(let ivc of analysisResult.ivcAnalysis){
              console.log("Got IVC properties: " + JSON.stringify(ivc));
              let ivcProperties: Property[]  = [];
              for (const ivcNode of ivc.nodes) {
                for(const ivcElement of ivcNode.elements) {
                  let ivcProperty = new Property(ivcElement.name, ivcElement.line - 1, component.uri, analysis, ivcElement.column - 1);
                  ivcProperty.state = "ivc";
                  ivcProperties.push(ivcProperty);
                }
              }
              analysis.addIVC(ivcProperties)
            }
          }

          if (analysisResult.ivcMust) {
              let ivcMust = analysisResult.ivcMust;
              let mustProperties: Property[]  = [];
              for (const ivcNode of ivcMust.nodes) {
                for(const ivcElement of ivcNode.elements) {
                  let ivcProperty = new Property(ivcElement.name, ivcElement.line - 1, component.uri, analysis, ivcElement.column - 1);
                  ivcProperty.state = "ivc";
                  mustProperties.push(ivcProperty);
                }
              }
              analysis.must = mustProperties;
          }

          if (previousActiveIvc !== undefined) {
            if (previousActiveIvc === -1 && analysis.must !== undefined) {
              analysis.setActiveIVC(previousActiveIvc);
            } else if (previousActiveIvc >= 0 && previousActiveIvc < analysis.ivcs.length) {
              analysis.setActiveIVC(previousActiveIvc);
            }
          }
          if (previousActiveMcs !== undefined && previousActiveMcs >= 0 && previousActiveMcs < analysis.mcss.length) {
            analysis.setActiveMCS(previousActiveMcs);
          }

          component.analyses.push(analysis);
        }
        
        if (component.analyses.length == 0) {
          component.state = ["passed"];
        }
        modifiedComponents.push(component);
      }
     
      this.updateAllComponents(modifiedComponents);
  }
  // Finish a running check
  public async checkComplete(uri: string, name: string){
    let mainComponent = this.findMainComponent(uri, name);
    // Ignore a completion that arrives after the run was cancelled: it would
    // mark the stopped node, whose analyses were cleared, as passed.
    if(!this._runningChecks.has(mainComponent)) return;
    mainComponent.hasRunningAnalysis = false;
    this._runningChecks.delete(mainComponent);
    if (mainComponent.analyses.length == 0) {
      mainComponent.state = ["passed"];
    }
    this.updateAllComponents([mainComponent]);
    return;
  }

  // Handle a single update from the LSP about a running realizability analysis.
  public handleRealizability(uri: string, name: string, values: string[]){
    let mainComponent = this.findMainComponent(uri, name);
    if(!this._runningChecks.has(mainComponent)) return;
    let modifiedComponents: Component[] = [];
    modifiedComponents.push(mainComponent);

    let results: any[] = values.map(s => JSON.parse(s));
      for (const nodeResult of results) {
        let component = this.findComponentByName(nodeResult.name, this._files);
        if (component === undefined) {
          console.log("Error: Could not find component " + nodeResult.name + " in any open file");
          continue;
        }
        for (const analysisResult of nodeResult.analyses) {
          let analysis: Analysis = new Analysis([], [], component);
          analysis.realizability = analysisResult.realizabilityResult.toLowerCase();
          if (analysisResult.context === "contract") {
            analysis.realizabilitySource = "contract"
            //begin finding conflicting set
            let conflictingSet: Property[] = [];
            analysisResult.conflictingSet[0]?.elements?.forEach((element: any) => {
              let property = new Property(element.name, element.line - 1, component.uri, analysis)
              conflictingSet.push(property);
            });
        
            conflictingSet.forEach(property => property.state = "conflicting");
            analysis.properties.push(...conflictingSet);
            if (conflictingSet.length == 0) {
              analysis.realizability = "realizable";
            } else {
              analysis.realizability = "unrealizable";
            }
          }
          else if (analysisResult.context === "environment") {
            analysis.realizabilitySource = "inputs"
          }
          else if (analysisResult.context === "type") {
            analysis.realizabilitySource = "type"
          } else if (analysisResult.context === "global constant"){
            analysis.realizabilitySource = "type"
          }
          else {
            analysis.realizabilitySource = "imported node"
          }
          component.analyses.push(analysis);
        }
        if (component.analyses.length == 0) { 
          component.state = ["passed"];
        }
        modifiedComponents.push(component);
      }
      if (results.length == 0) {
        mainComponent.state = ["passed"];
      }
      this.updateAllComponents(modifiedComponents);
  }

  public realizabilityComplete(uri: string, name: string){
    let mainComponent = this.findMainComponent(uri, name);
    // Ignore a completion that arrives after the run was cancelled.
    if(!this._runningChecks.has(mainComponent)) return;
    // The run is over, so a later edit must not stop it.
    mainComponent.hasRunningAnalysis = false;
    this._runningChecks.delete(mainComponent);
      if (mainComponent.state.length > 0 && mainComponent.state[0] === "running") {
      mainComponent.state = ["passed"];
    }
    this.updateAllComponents([mainComponent]);
  }

  public cancel(component: Component) {
    this._runningChecks.get(component)?.cancel();
  }

  private updateAllComponents(modifiedComponents: Component[]): void {
    for (const component of modifiedComponents) {
      this._treeDataChanged.fire(component);
    }
    this._codeLensesChanged.fire();
    this.updateDecorations();
  }

  public async interpret(uri: string, main: string, json: string): Promise<void> {
    await this.sendKind2Request<string>("kind2/interpret", uri, main, json).then(async (interp: string) => {
      WebPanel.createOrShow(this._context.extensionUri);
      await WebPanel.currentPanel?.sendMessage({ uri: uri, main: main, json: interp, type: "interp" });
    }).catch(reason => {
      window.showErrorMessage(reason.message);
    });
  }

  public async raw(component: Component): Promise<void> {
    await this.sendKind2Request<string[]>("kind2/getKind2Cmd", component.uri, component.name).then(async (cmd: string[]) => {
      cmd = cmd.map(o => o.replace("%20", " "));
      await tasks.executeTask(new Task({ type: "kind2" }, TaskScope.Workspace, component.name, "Kind 2", new ShellExecution(cmd[0], cmd.slice(1))));
    }).catch(reason => {
      window.showErrorMessage(reason.message);
    });
  }

  public async reveal(node: TreeNode, treeView: TreeView<TreeNode>): Promise<void> {
    await treeView.reveal(node);
  }

  public async counterExample(property: Property): Promise<void> {
    await this.sendKind2Request<string>("kind2/counterExample", property.parent.parent.uri, property.parent.parent.name,
    property.parent.abstract, property.parent.concrete, property.name).then((ce: string) => {
      WebPanel.createOrShow(this._context.extensionUri);
      WebPanel.currentPanel?.sendMessage({ uri: property.parent.parent.uri, main: property.parent.parent.name, json: ce, type: "cex" });
    }).catch(reason => {
      window.showErrorMessage(reason.message);
    });
  }

  
  public async deadlock(analysis: Analysis): Promise<void> {
    var name = analysis.parent.name
    var context = "";
    if (analysis.realizabilitySource === "inputs") {
      context = "environment"
    }
    else if (analysis.realizabilitySource === "contract") {
      context = "contract"
    }
    else if (analysis.realizabilitySource === "type") {
      context = "type"
    }
    await this.sendKind2Request<string>("kind2/deadlock", analysis.parent.uri, name, context).then((dl: string) => {
      WebPanel.createOrShow(this._context.extensionUri);
      WebPanel.currentPanel?.sendMessage({ uri: analysis.parent.uri, main: analysis.parent.name, json: dl, type : "dl" });
    }).catch(reason => {
      window.showErrorMessage(reason.message);
    });
  }
}
