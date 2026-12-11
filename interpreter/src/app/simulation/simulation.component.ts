import { Component, input, OnInit } from '@angular/core';
import { Interpretation, Stream, StreamValue } from 'src/assets/Interpretation';
import { VSCode } from 'src/assets/VSCode';

@Component({
    selector: 'app-simulation',
    templateUrl: './simulation.component.html',
    styleUrls: ['./simulation.component.css'],
    standalone: false
})
export class SimulationComponent implements OnInit {

  private _uri: string;
  private _main: string;
  private _components: Interpretation[];
  private _ndVars: any[];
  private _interp_mode: string;
  
  public constructor() {
    this._interp_mode = "interp";
    this._ndVars = [];
    this._uri = "";
    this._main = "";
    this._components = [];
    // Handle the message inside the webview
    window.addEventListener('message', event => {
      console.log(event);
      if (event.data.uri !== undefined && event.data.main !== undefined && event.data.json !== undefined && event.data.type !== undefined) {
        this._uri = event.data.uri;
        this._main = event.data.main;
        this._interp_mode = event.data.type;
        let json_data: any;
        try {
          json_data = JSON.parse(event.data.json)[0];
          console.log("Received data:", this._uri, this._main, json_data);
          } catch (e) {
          vscode.postMessage({ command: "showErrorMessage", text: "Kind 2 Error" });
          
          return;
        }
          
          this._ndVars = this.nonDeterministicVarsOf(json_data).map( (nd_var) => {return nd_var.name} ); 
          this._components = this.flatten(json_data);

      }
    });
    vscode.postMessage("ready");
  }

  public get components(): Interpretation[] {
    return this._components;
  }
  //This function only works if constants with a definition are taken out of the interpreter trace.
  private nonDeterministicVarsOf(json: any) {
    let streams : Array<any> = json.streams;
    let nd_streams : Array<any> = streams.filter((stream) => {
      let instant_values: Array<any> = stream.instantValues
      console.log(`Stream ${JSON.stringify(stream)} with instantValues ${instant_values} :: ${typeof instant_values}`); 
      return stream.instant_values == undefined && stream.class == "constant"; 
      }
    )
    return nd_streams;


  }
  public ngOnInit(): void {
  }

  private flatten(interp: Interpretation): Interpretation[] {
    let interps: Interpretation[] = [];
    let stack: Interpretation[] = [interp];
    while (stack.length !== 0) {
      let curr: Interpretation = stack.pop()!;
      interps.push(curr);
      if (curr.subnodes !== undefined) {
        for (let child of curr.subnodes.reverse()) {
          stack.push(child);
        }
      }
    }
    return interps;
  }

  public numCols(): number {
    let nCols = this._components[0].streams[0].instantValues.length;
    if (nCols == 0) {
      nCols = 10;
      this.changeColumns(nCols);
    }
    return nCols;
  }

  private hasND() : boolean {
    return this._ndVars.length > 0;
  }

  public isDisabled(component: Interpretation, stream: Stream, value?: StreamValue[]): boolean {
    return this.hasND() || component !== this._components[0] || stream.class !== "input"
      || (value !== undefined && this.isLockedStep(component, stream, value));
  }

  // A `const` input of the main node: only its first step can be edited.
  // Kind 2 also flags `const` streams of subnodes, but those are never
  // editable, so they are not treated as constant inputs here.
  public isConstantInput(component: Interpretation, stream: Stream): boolean {
    return component === this._components[0] && stream.class === "input" && stream.constant === true;
  }

  // True for every step of a constant input except the first.
  public isLockedStep(component: Interpretation, stream: Stream, value: StreamValue[]): boolean {
    return this.isConstantInput(component, stream) && value !== stream.instantValues[0];
  }

  // Copy the first step's value of a constant input to all its other steps.
  private propagateConstant(component: Interpretation, stream: Stream): void {
    if (!this.isConstantInput(component, stream) || stream.instantValues.length === 0) {
      return;
    }
    const first = stream.instantValues[0][1];
    for (let i = 1; i < stream.instantValues.length; ++i) {
      stream.instantValues[i][1] = structuredClone(first);
    }
  }

  public valueToString(value: any): string | String | undefined {
    if (value === undefined) {
      return undefined;
    }
    if (value.num !== undefined && value.den !== undefined) {
      return value.num.toString() + "/" + value.den.toString();
    }
    if(Array.isArray(value)) {
      return "[" + value.map(v => this.valueToString(v)).join(",") + "]";
    }
    if(typeof value === "boolean") {
      return value ? "true" : "false";

    }
    return value.toString();
  }

  public checkboxChanged(component: Interpretation, stream: Stream, value: (StreamValue)[], event: Event): void {
    if (this.isDisabled(component, stream, value)) {
      if (typeof value[1] === "boolean") {
        (event.target as HTMLInputElement).checked = value[1];
      }
    } else {
      value[1] = (event.target as HTMLInputElement).checked;
      this.propagateConstant(component, stream);
    }
  }
  public getValueFromString(val: string, type: string): StreamValue {
    switch (type) {
      case "int":
      case "subrange":
        return Number.parseInt(val);
        break;
      case "real":
        let i = val.indexOf("/");
        if (i === -1) {
          return Number.parseFloat(val);
        } else {
          return { num: Number.parseInt(val.substring(0, i)), den: Number.parseInt(val.substring(i + 1)) };
        }
        break;
      case "enum":
        return val;
        break;
      case "array":
        console.error("Array input not implemented yet");
        return Number.parseInt(val);
      case "bool":
        return val === "true";
      default:
        console.error("Unknown type: " + type);
        return -1;
    }
  }
  public inputChanged(component: Interpretation, stream: Stream, value: (StreamValue)[], event: Event): void {
     const type = stream.type;
     switch (type) {
      case "bool":
        value[1] = (event.target as HTMLInputElement).checked;
        break;
      case "int":
      case "real":
      case "enum":
      case "array":
      case "subrange":
        value[1] = this.getValueFromString((event.target as HTMLInputElement).value, type);
        break;
      default:
        console.error("Unknown type: " + type);
    }
    this.propagateConstant(component, stream);
  }

  public columnsChangedEvent(event: Event): void {
    this.changeColumns(Number.parseInt((event.target as HTMLInputElement).value));
  }

  private changeColumns(nCols: number): void {
    if (nCols < this._components[0].streams[0].instantValues.length) {
      for (let component of this._components) {
        for (let stream of component.streams) {
          stream.instantValues.splice(nCols);
        }
      }
    }
    else {
      for (let stream of this._components[0].streams) {
        for (let i = stream.instantValues.length; i < nCols; ++i) {
          if (stream.class === "input") {
            switch (stream.type) {
              case "bool":
              case "int":
              case "real":
              case "enum":
              case "array":
              case "subrange": {
                // New steps of a constant input take the value of its first step
                const newValue = this.isConstantInput(this._components[0], stream) && i > 0
                  ? structuredClone(stream.instantValues[0][1])
                  : this.defaultValueFor(stream.type, stream.typeInfo);
                stream.instantValues.push([i, newValue]);
                break;
              }
            }
          } else {
            stream.instantValues.push([i]);
          }
        }
      }
      for (let component of this._components.slice(1)) {
        for (let stream of component.streams) {
          for (let i = stream.instantValues.length; i < nCols; ++i) {
            stream.instantValues.push([i]);
          }
        }
      }
    }
  }

  public defaultValueFor(type: string, typeInfo: any): StreamValue {
    switch (type) {
      case "bool":
        return false;
      case "int":
        return 0;
      case "real":
        return 0.0;
      case "enum":
        return  typeInfo.values[0];
      case "array":
        return this.createNDimensionalArray(typeInfo.sizes, this.defaultValueFor(typeInfo.baseType, typeInfo.baseTypeInfo));
      case "subrange":
        return typeInfo.min ?? typeInfo.max;
      default:
        console.error("Unknown type: " + type);
        return -1;
    }
  }

  private createNDimensionalArray(sizes: number[], defaultValue: any = 0): any {
 
  
  if (sizes.length === 1) {
    return Array.from({length: sizes[0]}, () => defaultValue);
  }
  
  const [currentSize, ...remainingSizes] = sizes;
  return Array.from({length: currentSize}, () => 
    this.createNDimensionalArray(remainingSizes, defaultValue)
  );
}
  

  public simulateErrorMessage(): string { //could add more error messages here
    return this.hasND() ? `Cannot simulate nondeterministic systems (Variables: ${this._ndVars.join(", ")})` : "";

  }
  public simulateIsDisabled(): boolean { //could add more cases where simulating is not allowed
    return this.hasND() || this.isCexMode();
  }
  public isCexMode(): boolean {
    return this._interp_mode == "cex";
  }

  public simulate(): void {
    if(this.hasND()){
      // this should not be reachable by the simulate button since the 
      // simulate button should be disabled if nondeterministic vars are found
      vscode.postMessage({
        command: "showErrorMessage", 
        text : `Cannot simulate nondeterministic systems (Variables: ${this._ndVars.join(", ")})`
      });
      return;
    }
    let json: any[] = new Array();
    let mainComponent: Interpretation = this._components[0];
    let inputStreams: Stream[] = mainComponent.streams.filter(stream => stream.class === "input");
    let time: number = this._components[0].streams[0].instantValues.length;
    for (let i = 0; i < time; ++i) {
      let object: any = {};
      for (let stream of inputStreams!) {
        if (stream.name.includes(".")) {
          const path = stream.name.split(".");
          let subObj = object;
          for (let j = 0; j < path.length - 1; j++) {
            const name = path[j];
            if (subObj[name] === undefined) {
              subObj[name] = {};
            }
            subObj = subObj[name];
          }
          subObj[path[path.length - 1]] = this.valueToJSON(stream.instantValues[i][1]);
        }  else {
          object[stream.name] = this.valueToJSON(stream.instantValues[i][1]);
        }
      }
      json.push(object);
    }
    console.log("Simulating with JSON:", JSON.stringify(json));
    vscode.postMessage({ command: "kind2/interpret", args: [{ uri: this._uri, name: this._main }, JSON.stringify(json)] });
  }
  public valueToJSON(value: any): string | String | any[] | boolean | undefined {
    if (value === undefined) {
      return undefined;
    }
    if (value.num !== undefined && value.den !== undefined) {
      return value.num.toString() + "/" + value.den.toString();
    }
    // Convert elements too, so rationals inside arrays are sent as "num/den"
    if(Array.isArray(value)) {
      return value.map(v => this.valueToJSON(v));
    }
    if(typeof value === "boolean") {
      return value;

    }
    return value.toString();
  }




  public showArrayEditor: boolean = false;
  public currentStream: Stream | null = null;
  public unsavedValues: string[] | string[][] = [];
  public arrayValues: StreamValue[] = [];

  public getColIndices(): number[] {
    if (this.currentStream?.typeInfo.sizes.length === 2) {
      return Array.from({ length: this.currentStream?.typeInfo.sizes[1] }, (_, i) => i);
    } else if (this.currentStream?.typeInfo.sizes.length === 1) {
      return [-1];
    } else {
      return [];
    }
  }

  public getRowIndices(): number[] {
      return Array.from({ length: this.currentStream?.typeInfo.sizes[0] }, (_, i) => i);
   
  }

  public getArrayValue(row: number, col?: number): string | boolean {
    let ret: string = "";
    if(col !== undefined && col !== -1) {
      ret = (this.unsavedValues as string[][])[row][col];
    } else {
      ret = (this.unsavedValues as string[])[row];
    }
    if (this.currentStream?.typeInfo.baseType === 'bool') {
      return ret === "true";
    }
    return ret;
  }
  public getValueFromEvent(event: Event): string {
    if(this.currentStream?.typeInfo.baseType === 'bool') {
      return (event.target as HTMLInputElement).checked ? "true" : "false";
    }
    return (event.target as HTMLInputElement).value;
  }
  public arrayValueChanged( event: Event, row: number, col?: number): void {
    if(this.currentStream?.type == undefined){
      console.error("Current stream type is undefined");
      return;
    }
    if(col !== -1 && col !== undefined) {
      (this.unsavedValues as string[][])[row][col] = this.getValueFromEvent(event);
    } else{
      this.unsavedValues[row] = this.getValueFromEvent(event);

    }
  }
  // The array editor shows values without allowing edits wherever the
  // simulation table would not allow them (see isDisabled): outputs, locals,
  // subnode streams, nondeterministic systems, and the later steps of a
  // constant input.
  public arrayEditorReadOnly: boolean = false;
  private currentComponent: Interpretation | null = null;

  public openArrayEditor(component: Interpretation, stream: Stream, values: StreamValue[]): void {
    this.currentComponent = component;
    this.currentStream = stream;
    this.arrayEditorReadOnly = this.isDisabled(component, stream, values);


    if(values[1] !== undefined){
      this.arrayValues = values[1] as StreamValue[];
    } else {
      this.arrayValues = this.createNDimensionalArray(this.currentStream.typeInfo.sizes, "");
    }
    let numDims = this.currentStream.typeInfo.sizes.length;
    if(numDims === 1) {
      for (let i = 0; i < this.arrayValues.length; i++) {
          this.unsavedValues[i] = this.arrayValues[i].toString(); 
      }
    } else if(numDims === 2) {
      this.unsavedValues = this.arrayValues.map(row => (row as StreamValue[]).map(value => value.toString()));
    } else {
      return;
    }

    this.showArrayEditor = true;
  }

  public closeArrayEditor(): void {
    this.showArrayEditor = false;
    this.arrayEditorReadOnly = false;
    this.currentComponent = null;
    this.currentStream = null;
    this.arrayValues = [];
    this.unsavedValues = [];
  }

  public saveArray(): void {
    const is2D = Array.isArray(this.unsavedValues[0]);
    if(is2D){
      for (let i = 0; i < (this.unsavedValues as string[][]).length; i++) {
        const row = (this.unsavedValues as string[][])[i];
        for (let j = 0; j < row.length; j++) {
          (this.arrayValues[i] as StreamValue[])[j] = this.getValueFromString(row[j], this.currentStream?.typeInfo.baseType);
        }
      }
    }else {
      this.unsavedValues.forEach((value, index) => {
        this.arrayValues[index] = this.getValueFromString(value as string, this.currentStream?.typeInfo.baseType);

      });
    }

    if (this.currentComponent !== null && this.currentStream !== null) {
      this.propagateConstant(this.currentComponent, this.currentStream);
    }
    this.closeArrayEditor();
  }
  public showViewArrayButton(stream: Stream): boolean {
    if(stream.class === "output") {
        return stream.instantValues.some(value => value.length > 1);
    } 
    return true;
  }
}



declare const vscode: VSCode;
