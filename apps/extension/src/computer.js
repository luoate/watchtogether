// Extension adapter for the computer controller in @wt/agent-core. All room
// scheduling lives in the shared package; this file injects the extension's
// storage and the x.com tab provider.
import { createComputerController } from './agent-core/computer.js';
import { createTabXProvider } from './feed.js';

let controller = null;

function computerController() {
  if (!controller) {
    controller = createComputerController({
      storage: globalThis.chrome?.storage,
      xProvider: createTabXProvider(),
    });
  }
  return controller;
}

export function getSiteAccess(site) { return computerController().getSiteAccess(site); }
export function saveSiteAccess(site, input) { return computerController().saveSiteAccess(site, input); }

export function computerSettings() {
  return computerController().computerSettings();
}

export function saveComputerSettings(input) {
  return computerController().saveComputerSettings(input);
}

export function startComputer(input) {
  return computerController().startComputer(input);
}

export function restoreComputer(force = false) {
  return computerController().restoreComputer(force);
}

export function stopComputer() {
  return computerController().stopComputer();
}

export function forgetComputer() {
  return computerController().forgetComputer();
}

export function computerState() {
  return computerController().computerState();
}

export function shutdownComputer(options) {
  return computerController().shutdown(options);
}
