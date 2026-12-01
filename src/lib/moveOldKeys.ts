// Renames settings saved under the app's earlier name, so saved views, task types and display
// mode survive the rename. Matches on the suffix; a value already under the new name wins.
try {
  for (const key of Object.keys(localStorage)) {
    const suffix = /^[a-z]+-(custom-kanban-views|custom-task-types|eye-safe)$/.exec(key)?.[1]
    if (!suffix) continue
    const next = `vertex-reality-${suffix}`
    if (localStorage.getItem(next) === null) localStorage.setItem(next, localStorage.getItem(key)!)
    localStorage.removeItem(key)
  }
} catch { /* storage blocked: nothing to move */ }

export {}
