export type RequirementHost = "opencode" | "pi"

/** Only real host journeys count as E2E; unit declarations cannot satisfy the gate. */
export function requirementE2ESource(host: RequirementHost, file: string): boolean {
  return requirementE2ESurfaces(host, file).length > 0
}

/** Real surfaces a test file proves; paths, not declaration comments, decide. */
export function requirementE2ESurfaces(host: RequirementHost, file: string): string[] {
  const normalized = file.replaceAll("\\", "/")
  const prefixes: readonly (readonly [string, string])[] =
    host === "pi"
      ? [
          ["test/tui/", "tui"],
          ["test/runtime/", "sdk"],
          ["test/packed/", "sdk"],
          ["test/packed/", "packed"],
          ["test/matrix/", "packed"],
        ]
      : [
          ["test/e2e-desktop/", "desktop"],
          ["test/e2e-web/", "web"],
          ["test/e2e-tui/", "tui"],
          ["test/e2e-gui/", "gui"],
          ["test/runtime-e2e/", "runtime"],
          ["test/plugin-test/", "runtime"],
        ]
  const surfaces: string[] = []
  for (const [prefix, surface] of prefixes) {
    if (normalized.startsWith(prefix) && !surfaces.includes(surface)) surfaces.push(surface)
  }
  return surfaces
}

/** Machine-checked surface table: `opencode/ADP-034: desktop, web, tui`. */
export function requirementSurfaceTable(
  doc: string,
  catalogue: { all: string[] },
): Map<string, string[]> {
  const section = doc.split(/^## Required E2E surfaces$/m)[1]?.split(/^## /m)[0] ?? ""
  const table = new Map<string, string[]>()
  for (const match of section.matchAll(/^- `(opencode|pi)\/(ADP-\d{3})`: ?(.*)$/gm)) {
    // The regex groups above always capture all three fields.
    const host = String(match[1])
    const id = String(match[2])
    const raw = String(match[3])
    const surfaces = raw
      .split(",")
      .map((surface) => surface.trim())
      .filter((surface) => surface.length > 0)
    if (surfaces.length === 0) throw new Error(`requirements: malformed surface row ${match[0]}`)
    if (!catalogue.all.includes(id))
      throw new Error(`requirements: surface ID ${id} is not defined`)
    const key = `${host}/${id}`
    if (table.has(key)) throw new Error(`requirements: duplicate surface row for ${key}`)
    table.set(key, surfaces)
  }
  return table
}

/** Every live ID has exactly one scope; missing scopes fail closed. */
export function requirementCatalogue(
  doc: string,
  host: RequirementHost,
): { all: string[]; applicable: string[] } {
  const all = [...doc.matchAll(/^- \*\*ADP-\d{3}\*\*/gm)].map((match) => match[0].slice(4, 11))
  const duplicate = all.find((id, index) => all.indexOf(id) !== index)
  if (duplicate !== undefined) throw new Error(`requirements: ${duplicate} is defined twice`)
  const scopes = new Map<string, string>()
  for (const match of doc.matchAll(/^- \[([^\]]+)\]: (.+)$/gm)) {
    const separator = match[0].indexOf("]")
    const scope = match[0].slice(3, separator)
    if (scope !== "both" && scope !== "opencode" && scope !== "pi")
      throw new Error(`requirements: unknown scope ${scope}`)
    for (const id of match[0].slice(separator + 3).match(/ADP-\d{3}/g) ?? []) {
      if (!all.includes(id)) throw new Error(`requirements: scoped ID ${id} is not defined`)
      if (scopes.has(id)) throw new Error(`requirements: duplicate scope for ${id}`)
      scopes.set(id, scope)
    }
  }
  for (const id of all) {
    if (!scopes.has(id)) throw new Error(`requirements: ${id} has no scope`)
  }
  return {
    all,
    applicable: all.filter((id) => scopes.get(id) === "both" || scopes.get(id) === host),
  }
}
