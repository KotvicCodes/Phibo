// Checks the dashboard and popup stylesheets for dead and leaking rules.
// Run with: npm run audit:css
//
// 1. Every class in src/dashboard/shared.css must be used by some
//    component, since shared.css is global and dead rules would otherwise
//    accumulate silently.
// 2. Every component stylesheet must only use classes some component
//    renders, and every selector in it must include a class with the file's
//    prefix (declared in its header comment as "Class prefix: name"), so no
//    rule can style another component's markup.
import { readdirSync, readFileSync } from "fs"
import { join } from "path"

// Built with join so it matches the paths findFiles returns on every OS.
const sharedCssPath = join("src", "dashboard", "shared.css")

function findFiles(dir, extension) {
  const files = []

  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)

    if (entry.isDirectory()) {
      files.push(...findFiles(path, extension))
    } else if (entry.name.endsWith(extension) && !entry.name.includes(".test.")) {
      files.push(path)
    }
  }

  return files
}

// Strips comments and rule bodies, keeping selector lists, one per rule.
function selectorLists(css) {
  return css
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/@media[^{]*\{/g, "")
    .split(/\{[^{}]*\}/)
    .map((selectors) => selectors.replace(/\}/g, "").trim())
    .filter(Boolean)
}

const classPattern = /\.([a-zA-Z][\w-]*)/g
const problems = []

const componentSource = [
  ...findFiles("src", ".ts"),
  ...findFiles("src", ".tsx")
]
  .map((file) => readFileSync(file, "utf8"))
  .join("\n")

for (const selectors of selectorLists(readFileSync(sharedCssPath, "utf8"))) {
  for (const match of selectors.matchAll(classPattern)) {
    if (!componentSource.includes(match[1])) {
      problems.push(`${sharedCssPath}: .${match[1]} is not used by any component`)
    }
  }
}

for (const cssPath of findFiles("src", ".css")) {
  if (cssPath === sharedCssPath) {
    continue
  }

  const css = readFileSync(cssPath, "utf8")
  const prefix = css.match(/Class prefix: ([\w-]+)/)?.[1]
  if (!prefix) {
    problems.push(`${cssPath}: missing "Class prefix:" header comment`)
    continue
  }

  for (const selectorList of selectorLists(css)) {
    for (const selector of selectorList.split(",").map((part) => part.trim())) {
      // The page stylesheets own the document body.
      if (selector === "body") {
        continue
      }

      const classes = [...selector.matchAll(classPattern)].map((match) => match[1])

      if (!classes.some((name) => name === prefix || name.startsWith(`${prefix}-`))) {
        problems.push(`${cssPath}: "${selector}" has no .${prefix} class`)
      }

      for (const name of classes) {
        if (!componentSource.includes(name)) {
          problems.push(`${cssPath}: .${name} is not used by any component`)
        }
      }
    }
  }
}

if (problems.length === 0) {
  console.log("css: every class is used and every component rule is scoped.")
  process.exit(0)
}

for (const problem of [...new Set(problems)].sort()) {
  console.log(`  - ${problem}`)
}

process.exit(1)
