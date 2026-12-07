// Written for the Browser pack. The texts a host answers a cell with when it refuses something the contract says it must refuse, kept in one place so the host, prompt.md and the tests say the same thing.

/**
 * What a host answers, as the `code_profile_refused` refusal (contract rule 6), when a cell's `browser.open` asks for a saved profile. The gate stops that API route; it does not stop a cell, which runs as the user with
 * full Node and can read a profile's files, and the text says so rather than imply a boundary. It names the one route a saved profile has for the model (`profileTool`) and what code can do
 * meanwhile, with the tools a code space has; prompt.md says the same in fewer words.
 */
export function savedProfileRefusal(profile: string): string {
  const name = JSON.stringify(profile);
  return `a saved profile (${name}) is not opened from a code cell. Instead of code, call browser_run({ profileTool: { kind: "open", profile: ${name} } }): profileTool then drives it (state, snapshot, screenshot, inspect, act, close). `
    + `The person can also open it themselves: browser_view({ profile: ${name} }). `
    + "Meanwhile code can use a throwaway browser (leave profile out) or, if the user has allowed it, their own Chrome (app: { relay: true }).";
}
