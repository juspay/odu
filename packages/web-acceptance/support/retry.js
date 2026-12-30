/**
 * The scenario retry budget, and the one run that may not have one.
 *
 * Lives in plain JS for `./parallelism.js`'s reason: `cucumber.js` is loaded
 * by cucumber-js's own ESM loader, which need not read TypeScript.
 */

/**
 * `CUCUMBER_RETRY`, off (0) when unset. A retry that hides a reproducible
 * failure is worse than a red run, so nothing sets it by default.
 *
 * ON THE SOLID DEVELOPMENT-BUILD LANE (`ODU_E2E_SOLID_DEV` set) A BUDGET ABOVE
 * 0 IS REFUSED. That lane fails a scenario on a Solid finding from an `After`
 * hook on the scenario's World, and a retry runs the scenario again with a
 * fresh World: a finding raised on the first attempt and not on the second
 * would pass. A retry there can only hide a finding.
 */
/** @param {NodeJS.ProcessEnv} [env]
 *  @returns {number} */
export const retryBudget = (env = process.env) => {
  const budget = parseInt(env.CUCUMBER_RETRY || "0", 10);
  if (env.ODU_E2E_SOLID_DEV !== undefined && budget > 0) {
    throw new Error(
      `CUCUMBER_RETRY=${env.CUCUMBER_RETRY} on the Solid development-build lane ` +
        "(ODU_E2E_SOLID_DEV is set): a retry can only hide a Solid finding, so the " +
        "lane runs every scenario once.",
    );
  }
  return budget;
};
