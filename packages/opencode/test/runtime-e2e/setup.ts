import { afterAll } from "vitest"
import { closeAllHosts } from "./helpers.js"

// Restart scenarios start a first host they close by hand, and a timed-out
// test body can keep starting hosts after its own cleanup ran. Either leaks a
// serve process whose sandbox the test then deletes, so every file ends by
// reaping whatever is still registered.
afterAll(closeAllHosts)
