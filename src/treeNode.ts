/*
 * Copyright (c) 2021, Board of Trustees of the University of Iowa All rights reserved.
 *
 * Licensed under the MIT License. See LICENSE in the project root for license information.
 */

import { ThemeColor, ThemeIcon } from "vscode";
import * as vscode from 'vscode';

export type TreeNode = File | Component | Analysis | Property | Container;

export class File implements File {
  components: Component[];
  readonly parent: undefined;
  readonly line: number;

  constructor(readonly uri: string, public name: string) {
    this.components = [];
    this.line = 1;
    this.parent = undefined;
  }
  /**
   * Finds a component by name in this file.
   * If useGenericTypeInName is true, it will match the full
   * name including generic type parameters (if present).
   * If false, it will match only the base name.
   */
  public findComponent(name: string, useGenericTypeInName: boolean = false): Component | undefined {
    if (useGenericTypeInName) {
      return this.components.find(c => c.name === name);
    } else {
      return this.components.find(c => c.name === name.split("<")[0]);
    }
  }
}

export type RealizabilityResult = "realizable" | "unrealizable"


export class Container{
  // Potentially an oversight with how the TreeNode type works:
  // It is assumed every TreeNode has a line in the file it's associated with,
  // but this type breaks that assumption. The purpose of the line field is so
  // you can use the "show source" button in the TreeView. Same for uri.
  // It is impossible for the extension in its current state to ever access
  // these variables, but it supresses the type checker errors
  line: number = -1;
  uri: string = "undefined";
  value: number | undefined;
  children: TreeNode[];
  constructor(readonly parent: TreeNode, children: TreeNode[], readonly name: string, readonly tag: string, 
    value?: number, line?: number, uri? : string){
    this.line = line ?? this.line;
    this.uri = uri ?? this.uri;
    this.children = children;
    this.value = value;
  }
  private get parentAnalysis(): Analysis{
     
    return this.parent.parent as Analysis
  }
  get icon(){
    if(this.parentAnalysis.activeIVC == this.value || this.parentAnalysis.activeMCS == this.value){
      return new ThemeIcon("pass-filled");
    }
    else return undefined
  }
  public activateIVC() {
   if(this.tag != "ivc_button"){
      throw new Error("Function parentAnalysis was called in error: this Container does not have tag 'ivc_button'.");
    }
    this.parentAnalysis.setActiveIVC(this.value);
    vscode.commands.executeCommand('kind2/showSource', this);
    
  }

  public activateMCS() {
   if(this.tag != "mcs_button"){
      throw new Error("Function parentAnalysis was called in error: this Container does not have tag 'mcs_button'.");
    }
    
    this.parentAnalysis.setActiveMCS(this.value);
    vscode.commands.executeCommand('kind2/showSource', this);
  }
}
export type component_kind = "typeDecl" | "constDecl" | "paramDecl" | "nodeDecl" | "lemmaDecl";
export class Component {
  private _state: State[];
  private _analyses: Analysis[];
  private _imported: boolean;
  private _hasRefType: boolean;
  private _kind: component_kind;
  private _hasRunningAnalysis: boolean;
  get hasRunningAnalysis () { return this._hasRunningAnalysis  }
  set hasRunningAnalysis (value : boolean) { this._hasRunningAnalysis = value;}
  set analyses(analyses: Analysis[]) { this._analyses = analyses; }
  get analyses(): Analysis[] { return this._analyses; }
  set imported(imported: boolean) { this._imported = imported; }
  get imported(): boolean { return this._imported; }
  set hasRefType(hasRefType: boolean) { this._hasRefType = hasRefType; }
  get hasRefType(): boolean { return this._hasRefType;}
  get typeDecl(): boolean { return this._kind == "typeDecl"; }
  get constDecl(): boolean { return this._kind == "constDecl";}
  get paramDecl(): boolean {return this._kind == "paramDecl";}
  get nodeDecl(): boolean {return this._kind == "nodeDecl";}
  get lemmaDecl(): boolean {return this._kind == "lemmaDecl";}
  set kind(kind: string){
    switch(kind){
      case "constDecl":
      case "nodeDecl":
      case "typeDecl":
      case "paramDecl":
      case "lemmaDecl":
        this._kind = kind;
        break;
      case "node":
      case "function":
        this._kind = "nodeDecl";
        break;
      case "lemma":
        this._kind = "lemmaDecl";
        break;
      default:
        throw new Error(`Component kind must be of the type \"constDecl\",\"paramDecl\",\"typeDecl\", or \"nodeDecl\". Got \"${kind}\"`);
    }
  }
  get kind(){return this._kind;}
  set state(state: State[]) {
    if (this._analyses.length == 0) {
      this._state = state;
    }
  }

  get ivcProperties(): Property[] {
    let ivcProperties: Property[] = [];
    for (const analysis of this._analyses) {
      for (const property of analysis.ivcPropertiesDisplay) {
        ivcProperties.push(property);
      }
    }
    return ivcProperties;
  }
  get mcsProperties(): Property[] {
    let mcsProperties: Property[] = [];
    for (const analysis of this._analyses) {
      for (const property of analysis.mcsPropertiesDisplay) {
        mcsProperties.push(property);
      }
    }
    return mcsProperties;
  }
  
  get properties(): Property[] {
    let passedProperties = new Map<string, Property>();
    let reachableProperties = new Map<string, Property>();
    let failedProperties = new Map<string, Property>();
    let unreachableProperties = new Map<string, Property>();
    let unknownProperties = new Map<string, Property>();
    let erroredProperties = new Map<string, Property>();
    for (const analysis of this._analyses) {
      for (const property of analysis.properties) {
        if (property.state === "passed") { passedProperties.set(property.name, property); }
        if (property.state === "reachable") { reachableProperties.set(property.name, property); }
        if (property.state === "failed") { failedProperties.set(property.name, property); }
        if (property.state === "unreachable") { unreachableProperties.set(property.name, property); }
        if (property.state === "unknown") { failedProperties.set(property.name, property); }
        if (property.state === "conflicting") { failedProperties.set(property.name, property); }
        if (property.state === "errored") { erroredProperties.set(property.name, property); }
      }
    }
    let properties: Property[] = [];
    for (const entry of passedProperties) {
      failedProperties.delete(entry[0]);
      unknownProperties.delete(entry[0]);
      reachableProperties.delete(entry[0]);
      unreachableProperties.delete(entry[0]);
      properties.push(entry[1]);
    }
    for (const entry of failedProperties) {
      properties.push(entry[1]);
    }
    for (const entry of reachableProperties) {
      properties.push(entry[1]);
    }
    for (const entry of unreachableProperties) {
      properties.push(entry[1]);
    }
    for (const entry of unknownProperties) {
      properties.push(entry[1]);
    }
    for (const entry of erroredProperties) {
      properties.push(entry[1]);
    }
    return properties;
  }
  get state(): State[] {
    console.log("Getting state for component " + this.name);
     if (this._hasRunningAnalysis) {
      console.log("Component " + this.name + " has a running analysis. Returning state: running");
      return ["running"];
    }
    if (this._analyses.length == 0) {
      console.log("Component " + this.name + " has no analyses. Returning state: " + this._state);
      return this._state;
    }
    // The answer for a property is the
    // one from the latest analysis that has it: an earlier counterexample may be
    // spurious, found with a subsystem's contract in place of its definition.
    let latestStates = new Map<string, State>();
    var ret : State[] = [];
    for (const analysis of this._analyses) {
      for (const property of analysis.properties) {
        console.log("Component " + this.name + " has property " + property.name + " with state " + property.state);
        latestStates.set(property.name, property.state);
      }
      // "Trivial" type declaration realizability checks give a question mark
      if (analysis.realizability === "realizable" && !this.hasRefType && analysis.realizabilitySource === "type") {
        return ["type realizable"]
      }
      if (analysis.realizability === "realizable" && analysis.realizabilitySource === "contract") { 
        ret.push("contract realizable"); 
      }
      if (analysis.realizability === "realizable" && analysis.realizabilitySource === "inputs") { 
        ret.push("inputs realizable"); 
      }
      if (analysis.realizability === "realizable" && analysis.realizabilitySource === "type") { 
        ret.push("type realizable"); 
      }
      if (analysis.realizability === "unrealizable" && analysis.realizabilitySource === "contract") { 
        ret.push("contract unrealizable"); 
      }
      if (analysis.realizability === "unrealizable" && analysis.realizabilitySource === "inputs") { 
        ret.push("inputs unrealizable"); 
      }
      if (analysis.realizability === "unrealizable" && analysis.realizabilitySource === "type") { 
        ret.push("type unrealizable"); 
      }
    }
    if (ret.length !== 0) {
      console.log("Component " + this.name + " has realizability results: " + ret.join(", "));
      return ret;
    }
    let passedProperties = new Set<string>();
    let failedProperties = new Set<string>();
    let unknownProperties = new Set<string>();
    let erroredProperties = new Set<string>();
    for (const [name, state] of latestStates) {
      if (state === "passed" || state === "reachable") { passedProperties.add(name); }
      if (state === "failed" || state === "unreachable") { failedProperties.add(name); }
      if (state === "unknown") { unknownProperties.add(name); }
      if (state === "errored") { erroredProperties.add(name); }
    }
    if (erroredProperties.size !== 0) {
      console.log("Component " + this.name + " has errored properties: " + Array.from(erroredProperties).join(", "));
      return ["errored"];
    }
    if (failedProperties.size !== 0) {
      return ["failed"];
    }
    // A node is only passed if Kind 2 proved every property, not just some.
    if (unknownProperties.size !== 0) {
      return ["unknown"];
    }
    if (passedProperties.size !== 0) {
      return ["passed"]
    }
    if(this.analyses.some(a => a.hasMCS)){
      if(this.analyses.some(a => a.mcss.length > 0)){
        return ["failed"];
      } else {
        return ["passed"];
      }
    }
    console.log("Component " + this.name + " has no properties and no analyses. Returning unknown state.");
    return ["unknown"];
  }
  containsUnrealizable() {
    return this.state.some(str => str.includes("unrealizable"))
  }
  get uri(): string { return this.parent.uri; }
  constructor(readonly name: string, readonly line: number, readonly contractLine: number, readonly parent: File, readonly importedComp: string, readonly hasRefinementType: boolean, compKind: string) {
    this._state = ["pending"];
    this._analyses = [];
    this._imported = importedComp === "true";
    this._kind = compKind as component_kind;
    this.kind = compKind;
    this._hasRefType = hasRefinementType;
    this._hasRunningAnalysis = false;

  }
}

export type RealizabilitySource = "inputs" | "contract" | "imported node" | "type" | "unknown";

// TODO Probably should make a hierarchy of Analysis with subclasses:
//  MCSAnalysis and IVCAnalysis. Potentially merge MCS and IVC functionality since they are mostly the same
export class Analysis {
  
  
  private _activeMCS: number | undefined;
  private _mcss: Property[][];
  private _hasMCS: boolean;
  
  private _activeIvc: number | undefined;
  private _ivcs: Property[][];
  private _must: Property[] | undefined;
  
  private _properties: Property[];
  private _realizability: RealizabilityResult | undefined;
  private _realizabilitySource: RealizabilitySource;
  set properties(properties: Property[]) { this._properties = properties; }
  get properties(): Property[] { return this._properties; }


  get ivcPropertiesDisplay(): Property[] { 
    if(this._activeIvc === undefined) return [];
    if(this._activeIvc === -1) {
      if (this._must === undefined){
        console.error("Error: must is undefined but is currently selected as the active IVC. This should not happen.");
        return [];
      }
      return  this._must;
    }
    return this._ivcs[this._activeIvc]; 
  }
  get must() : (Property [] | undefined) { return this._must}
  set must(must: Property[]){this._must = must}
  public addIVC(ivc: Property[]){
    if(this._ivcs.length == 0) this._activeIvc = 0;
    this._ivcs.push(ivc);
  }
  public setActiveIVC(selection: number | undefined){
    if(selection === undefined || selection >= this._ivcs.length || selection < -1){
      throw new Error(`Selection index ${selection} is out of bounds for IVCs of length ${this._ivcs.length}`);
    }
    this._activeIvc = selection;
  }
  get activeIVC(){
    return this._activeIvc;
  }
  get hasIVC(){
    return this._ivcs.length != 0 || this.must != undefined;
  }
  get ivcs() {return this._ivcs}


  get mcss() {return this._mcss}

  set hasMCS(value: boolean){
    this._hasMCS = value;
  }
  public addMCS(mcs: Property[]){
    mcs.forEach((property, index) => {
    });
    if(this._mcss.length == 0) this._activeMCS = 0;
    this._mcss.push(mcs);
  }

  get hasMCS(){
    return this._hasMCS;
  }
  get activeMCS(){
    return this._activeMCS;
  }

  get mcsPropertiesDisplay(): Property[] {
    if(this._activeMCS === undefined) return [];
    return this._mcss[this._activeMCS]; 
  }
  public setActiveMCS(selection: number | undefined){
    if(selection === undefined || selection >= this._mcss.length || selection < 0){
      throw new Error(`Selection index ${selection} is out of bounds for MCSs of length ${this._mcss.length}`);
    }
    this._activeMCS = selection;
  }
  
  set realizability(realizability: RealizabilityResult | undefined) { this._realizability = realizability; }
  get realizability(): RealizabilityResult | undefined { return this._realizability; }
  set realizabilitySource(realizabilitySource: RealizabilitySource) { this._realizabilitySource = realizabilitySource; }
  get realizabilitySource(): RealizabilitySource { return this._realizabilitySource; }
  
  constructor(readonly abstract: String[], readonly concrete: String[], readonly parent: Component) {
    this._properties = [];
    this._ivcs = [];
    this._mcss = [];
    this._activeIvc = undefined;
    this._activeMCS = undefined;
    this._hasMCS = false;
    this._must = undefined;
    this._realizabilitySource = "unknown";
  }
}

export class Property {
  private _state: State;
  set state(state: State) { this._state = state; }
  get state(): State { return this._state; }
  constructor(
    readonly name: string,
    readonly line: number,
    readonly uri: string,
    readonly parent: Analysis,
    readonly startCol?: number,
    readonly expr?: string
  ) {
    this._state = "pending";
  }
}

export type State = 
  "pending" | "running" | "passed" | "reachable" | "failed" | "unreachable" 
| "unknown" | "stopped" | "errored" | "realizable" | "unrealizable" | "inputs realizable"
| "inputs unrealizable" | "contract realizable" | "contract unrealizable"
| "type realizable" | "type unrealizable" | "conflicting" | "ivc" | "mcs property" | "mcs cut";

export function statePath(state: State) {
  switch (state) {
    case "pending":
      return "icons/pending.svg";
    case "running":
      return "icons/running.svg";
    case "passed":
    case "reachable":
    case "contract realizable":
    case "inputs realizable": 
    case "type realizable":
    case "realizable":
      return "icons/passed.svg";
    case "failed":
    case "unreachable":
    case "unrealizable":
    case "inputs unrealizable":
    case "contract unrealizable":
    case "type unrealizable":
    case "conflicting":
      return "icons/failed.svg";
    case "unknown":
      return "icons/unknown.svg";
    case "stopped":
      return "icons/stopped.svg";
    case "errored":
      return "icons/errored.svg";
    case "mcs property":
      return "icons/arrow-right-red.svg";
    case "mcs cut":
      return "icons/arrow-right-yellow.svg";
    case "ivc":
      return "icons/arrow-right-green.svg";
  }
}

export function stateIcon(state: State) {
  switch (state) {
    case "pending":
      return new ThemeIcon("$(testing-unset-icon)", new ThemeColor("testing.iconUnset"));
    case "running":
      return new ThemeIcon("$(history)", new ThemeColor("testing.iconQueued"));
    case "passed":
    case "reachable":
    case "contract realizable":
    case "inputs realizable": 
    case "type realizable":
    case "realizable":
      return new ThemeIcon("$(testing-passed-icon)", new ThemeColor("testing.iconPassed"));
    case "failed":
    case "unreachable":
    case "unrealizable":
    case "inputs unrealizable":
    case "contract unrealizable":
    case "type unrealizable":
    case "conflicting":
      return new ThemeIcon("$(testing-failed-icon)", new ThemeColor("testing.iconFailed"));
    case "unknown":
      return new ThemeIcon("$(question)", new ThemeColor("testing.iconQueued"));
    case "errored":
      return new ThemeIcon("$(testing-error-icon)", new ThemeColor("testing.iconErrored"));
  }
}


export function stateColor(state: State): ThemeColor | undefined {
  switch (state) {
    case "pending":
    case "running":
    case "failed":
    case "unreachable":
    case "stopped":
    case "unrealizable":
    case "contract unrealizable":
    case "type unrealizable":
    case "conflicting":
    case "passed":
    case "reachable":
    case "realizable":
    case "contract realizable":
    case "type realizable":
    case "inputs realizable":
    case "unknown":
    case "errored":
    case "inputs unrealizable":
    case "ivc":
    case "mcs cut":
    case "mcs property":
      return undefined; // Invisible highlight, can hover to see text

    // Useful highlight colors
    // return new ThemeColor("editorOverviewRuler.deletedForeground");
    // return new ThemeColor("editorOverviewRuler.warningForeground");
    // return new ThemeColor("editorOverviewRuler.addedForeground");
  }
  throw new Error(`Unknown state: ${state}`); 
}
