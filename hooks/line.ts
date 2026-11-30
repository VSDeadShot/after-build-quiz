// One step at a time, in the order given: queue.json and active.json are loaded, changed and saved in
// steps, so two of them never race in this process. A step must be short: model calls and pack building
// stay off the line. A step must not await another step on its own line (it would wait for itself).
// A step that fails gives its caller undefined and never stops the steps after it.
export type Line = <T>(step: () => Promise<T>) => Promise<T | undefined>

export const makeLine = (): Line => {
  let last: Promise<unknown> = Promise.resolve()
  return step => {
    const ran = last.then(() => step()).catch(() => undefined)
    last = ran
    return ran
  }
}
