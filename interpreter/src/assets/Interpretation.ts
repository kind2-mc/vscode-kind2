export type Interpretation = {
    blockType: string,
    name: string,
    streams: Stream[],
    activeModes: any
    subnodes: Interpretation[] | undefined
}

export type StreamValue = boolean | number | string | { num: number, den: number } | StreamValue[] ;

export type Stream = {
    name: string,
    type: string,
    typeInfo: any,
    class: string,
    // Set by Kind 2 for `const` inputs: their value is the same at every step
    constant?: boolean,
    //instantValues: StreamValue[time][?]
    instantValues: StreamValue[][]
}