import { readFileSync } from "node:fs"
import { expect, it } from "vitest"
import {
  requirementCatalogue,
  requirementE2ESource,
  requirementE2ESurfaces,
  requirementSurfaceTable,
} from "../requirements.js"

const doc =
  "- **ADP-001** — shared\n- **ADP-002** — OpenCode\n- **ADP-003** — Pi\n- [both]: ADP-001\n- [opencode]: ADP-002\n- [pi]: ADP-003"

it("counts only the selected host's real SDK, packed and UI journeys as E2E", () => {
  for (const prefix of ["runtime", "packed", "tui", "matrix"])
    expect(requirementE2ESource("pi", `test/${prefix}/journey.spec.ts`)).toBe(true)
  expect(requirementE2ESource("pi", "test\\packed\\journey.spec.ts")).toBe(true)
  expect(requirementE2ESource("pi", "test/unit.test.ts")).toBe(false)
  expect(requirementE2ESource("pi", "test/e2e-tui/journey.spec.ts")).toBe(false)
  for (const prefix of ["runtime-e2e", "e2e-web", "e2e-gui", "e2e-tui", "plugin-test"])
    expect(requirementE2ESource("opencode", `test/${prefix}/journey.spec.ts`)).toBe(true)
  expect(requirementE2ESource("opencode", "test/packed/journey.spec.ts")).toBe(false)
})

it("keeps all IDs known while requiring only a host's applicable requirements", () => {
  expect(requirementCatalogue(doc, "opencode")).toEqual({
    all: ["ADP-001", "ADP-002", "ADP-003"],
    applicable: ["ADP-001", "ADP-002"],
  })
  expect(requirementCatalogue(doc, "pi").applicable).toEqual(["ADP-001", "ADP-003"])
  expect(requirementCatalogue("- ADP-049 — Retired", "pi")).toEqual({ all: [], applicable: [] })
})

it("rejects missing, unknown and duplicate scopes instead of silently skipping requirements", () => {
  expect(() => requirementCatalogue("- **ADP-001** — missing", "pi")).toThrow(
    "ADP-001 has no scope",
  )
  expect(() => requirementCatalogue(`${doc}\n- [typo]: ADP-001`, "pi")).toThrow(
    "unknown scope typo",
  )
  expect(() => requirementCatalogue(`${doc}\n- [pi]: ADP-999`, "pi")).toThrow(
    "ADP-999 is not defined",
  )
  expect(() => requirementCatalogue(`${doc}\n- [pi]: ADP-001`, "pi")).toThrow(
    "duplicate scope for ADP-001",
  )
  expect(requirementCatalogue("- [both]: none", "opencode")).toEqual({ all: [], applicable: [] })
})

it("rejects an ID defined twice instead of silently counting it once", () => {
  expect(() => requirementCatalogue(`${doc}\n- **ADP-002** — again`, "opencode")).toThrow(
    "ADP-002 is defined twice",
  )
})

it("reads CRLF documents the same as LF documents", () => {
  expect(requirementCatalogue(doc.replaceAll("\n", "\r\n"), "pi")).toEqual(
    requirementCatalogue(doc, "pi"),
  )
})

it("keeps the real requirements document consistent for both hosts", () => {
  const text = readFileSync(new URL("../../docs/REQUIREMENTS.md", import.meta.url), "utf8")
  const opencode = requirementCatalogue(text, "opencode")
  const pi = requirementCatalogue(text, "pi")
  expect(pi.all).toEqual(opencode.all)
  // The retired ID stays reserved: defined nowhere and never reused.
  expect(pi.all).not.toContain("ADP-049")
  expect(text).toContain("ADP-049")
  // Numbering is contiguous apart from the retired ID, so a typo'd ID cannot hide.
  // Ordering is by section, not by number, so compare the numbering as a set.
  const numbers = pi.all.map((id) => Number(id.slice(4))).sort((a, b) => a - b)
  expect(numbers).toEqual(
    Array.from({ length: Math.max(...numbers) }, (_, index) => index + 1).filter(
      (number) => number !== 49,
    ),
  )
  // The Pi-only block binds to Pi alone; OpenCode-only IDs never bind to Pi.
  for (const id of [
    "ADP-057",
    "ADP-058",
    "ADP-059",
    "ADP-060",
    "ADP-061",
    "ADP-062",
    "ADP-063",
    "ADP-064",
    "ADP-065",
  ]) {
    expect(pi.applicable).toContain(id)
    expect(opencode.applicable).not.toContain(id)
  }
  for (const id of ["ADP-025", "ADP-033", "ADP-034", "ADP-040", "ADP-044"]) {
    expect(opencode.applicable).toContain(id)
    expect(pi.applicable).not.toContain(id)
  }
  // Shared requirements apply to both.
  for (const id of ["ADP-001", "ADP-013", "ADP-024", "ADP-056"]) {
    expect(pi.applicable).toContain(id)
    expect(opencode.applicable).toContain(id)
  }
})

it("maps real E2E paths to host-specific surfaces", () => {
  expect(requirementE2ESurfaces("opencode", "test/e2e-desktop/a.spec.ts")).toEqual(["desktop"])
  expect(requirementE2ESurfaces("opencode", "test/e2e-web/a.spec.ts")).toEqual(["web"])
  expect(requirementE2ESurfaces("opencode", "test/e2e-tui/a.spec.ts")).toEqual(["tui"])
  expect(requirementE2ESurfaces("opencode", "test/e2e-gui/a.spec.ts")).toEqual(["gui"])
  expect(requirementE2ESurfaces("opencode", "test/runtime-e2e/a.test.ts")).toEqual(["runtime"])
  expect(requirementE2ESurfaces("opencode", "test\\plugin-test\\a.ts")).toEqual(["runtime"])
  expect(requirementE2ESurfaces("opencode", "test/unit.test.ts")).toEqual([])
  expect(requirementE2ESurfaces("pi", "test/tui/a.spec.ts")).toEqual(["tui"])
  expect(requirementE2ESurfaces("pi", "test/runtime/a.test.ts")).toEqual(["sdk"])
  expect(requirementE2ESurfaces("pi", "test/packed/a.spec.ts")).toEqual(["sdk", "packed"])
  expect(requirementE2ESurfaces("pi", "test/matrix/a.spec.ts")).toEqual(["packed"])
  expect(requirementE2ESurfaces("pi", "test/unit.test.ts")).toEqual([])
})

it("parses the required surface table and rejects malformed or unknown rows", () => {
  const suffix =
    "\n## Required E2E surfaces\n- `opencode/ADP-001`: desktop, web\n- `pi/ADP-002`: tui\n"
  const table = requirementSurfaceTable(doc + suffix, { all: ["ADP-001", "ADP-002", "ADP-003"] })
  expect(table.get("opencode/ADP-001")).toEqual(["desktop", "web"])
  expect(table.get("pi/ADP-002")).toEqual(["tui"])
  expect(table.size).toBe(2)
  expect(requirementSurfaceTable(doc, { all: ["ADP-001"] }).size).toBe(0)
  expect(() =>
    requirementSurfaceTable(doc + "\n## Required E2E surfaces\n- `opencode/ADP-003`: desktop\n", {
      all: ["ADP-001", "ADP-002", "ADP-003"],
    }),
  ).not.toThrow()
  expect(() =>
    requirementSurfaceTable(doc + "\n## Required E2E surfaces\n- `opencode/ADP-999`: desktop\n", {
      all: ["ADP-001", "ADP-002", "ADP-003"],
    }),
  ).toThrow("surface ID ADP-999 is not defined")
  expect(() =>
    requirementSurfaceTable(
      doc + "\n## Required E2E surfaces\n- `opencode/ADP-001`: desktop\n## Next\n",
      { all: ["ADP-001"] },
    ),
  ).not.toThrow()
  expect(() =>
    requirementSurfaceTable(
      doc +
        "\n## Required E2E surfaces\n- `opencode/ADP-001`: desktop\n- `opencode/ADP-001`: web\n",
      {
        all: ["ADP-001"],
      },
    ),
  ).toThrow("duplicate surface row for opencode/ADP-001")
  expect(() =>
    requirementSurfaceTable(doc + "\n## Required E2E surfaces\n- `opencode/ADP-001`: \n", {
      all: ["ADP-001"],
    }),
  ).toThrow("malformed surface row")
})

it("declares every required surface on a known applicable requirement", () => {
  const text = readFileSync(new URL("../../docs/REQUIREMENTS.md", import.meta.url), "utf8")
  const opencode = requirementCatalogue(text, "opencode")
  const pi = requirementCatalogue(text, "pi")
  const table = requirementSurfaceTable(text, opencode)
  for (const key of table.keys()) {
    const [host, id] = key.split("/")
    expect(["opencode", "pi"]).toContain(host)
    expect(id).toBeDefined()
    expect(host === "opencode" ? opencode.all : pi.all).toContain(id)
  }
})
