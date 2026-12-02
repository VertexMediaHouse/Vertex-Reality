// Weekly snapshots of the record store, kept in this browser's IndexedDB (localStorage is far too
// small for several copies). Restoring one writes it back to Supabase.
import { db, replaceAll } from './db'
import { supabase } from './supabase'
import { deleteFile, getFile, listFiles, putFile } from './mock/files'
import type { Tables } from './types'

const PREFIX = 'backup/'
const WEEK = 7 * 86400e3
/** Two months of weekly snapshots. Older ones are pruned as new ones land. */
const KEEP = 8

/** Every table a restore has to put back. A JSON file missing any of them is rejected. */
const REQUIRED = [
  'profiles', 'contacts', 'properties', 'pipelines', 'stages',
  'leads', 'lead_activities', 'tasks', 'tickets', 'documents',
] as const
/** Exported and restored when present. Older backups predate these, so they are optional. */
export const TABLES = [...REQUIRED, 'doc_folders', 'goals'] as const

export interface BackupFile { version: number; taken_at: string; tables: Tables; files?: Record<string, string> }

export const GOOGLE_SHEET_URL =
  (import.meta.env.VITE_GOOGLE_SHEET_URL as string | undefined) ||
  'https://docs.google.com/spreadsheets/d/1MXf6L8xwqRumBmlQKJqgKq0m3ImMleylEUf9quLpxgQ/edit?gid=954119180#gid=954119180'
export const GOOGLE_SCRIPT_WEBAPP_URL =
  (import.meta.env.VITE_GOOGLE_SCRIPT_WEBAPP_URL as string | undefined) ||
  'https://script.google.com/macros/s/AKfycbzSLUCBuAMI5SQQCjvXHqiVNymoi8fLZI2HTBuqrBFIp4wwA36m0r40UHAbj17JV-uJeA/exec'

export const takenAt = (key: string) => key.slice(PREFIX.length)

/** Newest first. */
export const listBackups = () => listFiles(PREFIX).then(keys => keys.sort().reverse())

/** What the Apps Script (public/api/backup/backup_script.gs) reports about itself. */
export interface SheetStatus {
  version: number
  configured: boolean
  scheduled: boolean
  lastSyncAt: string | null
  counts: [string, number | string][]
}

const OUTDATED = 'The Google Apps Script is out of date. Paste public/api/backup/backup_script.gs into it and redeploy (steps are at the top of that file).'

async function callScript(init?: RequestInit) {
  const res = await fetch(GOOGLE_SCRIPT_WEBAPP_URL, init).catch(() => { throw new Error('Could not reach the Google Apps Script. Check the web app URL and your connection.') })
  if (!res.ok) throw new Error(`Google Apps Script returned status ${res.status}`)
  const data = await res.json().catch(() => { throw new Error(OUTDATED) })
  if (data?.status === 'error') throw new Error(data.message || 'Google Sheets sync failed')
  return data as SheetStatus
}

/** Live status from the script, shared by every device (not this browser's memory). */
export async function getSheetStatus() {
  const s = await callScript()
  // The v3 script had no doGet. Never POST to it: it would wipe every tab with an empty payload.
  if (!(s.version >= 4)) throw new Error(OUTDATED)
  return s
}

/** Ask the script to pull every table from Supabase now. No records leave the browser. */
export async function syncToGoogleSheet() {
  const s = await getSheetStatus()
  if (!s.configured) throw new Error('The Apps Script has no Supabase credentials yet. Add SUPABASE_URL and SUPABASE_SERVICE_KEY under its Script Properties.')
  // text/plain avoids a CORS preflight, which Apps Script cannot answer.
  return callScript({ method: 'POST', body: '{}', headers: { 'Content-Type': 'text/plain;charset=utf-8' } })
}

export async function takeBackup(at = new Date().toISOString()) {
  const body: BackupFile = { version: 3, taken_at: at, tables: db }
  await putFile(PREFIX + at, new Blob([JSON.stringify(body)], { type: 'application/json' }))
  for (const old of (await listBackups()).slice(KEEP)) await deleteFile(old)
  return at
}

let checking: Promise<string | null> | null = null

/**
 * Checked once when the app loads, which is the only scheduler a browser tab offers.
 * Memoised, so two mounts in the same page load cannot both race in and write a snapshot.
 * ponytail: a tab left closed for a month gets one snapshot on reopening, not four.
 * Move this to a cron job on the server once the store is Postgres.
 */
export function weeklyBackup() {
  return (checking ??= checkAndTake())
}

async function checkAndTake() {
  try {
    const [latest] = await listBackups()
    if (latest && Date.now() - Date.parse(takenAt(latest)) < WEEK) return null
    return await takeBackup()
  } catch {
    return null // no IndexedDB (private window, blocked storage) - the app still works
  }
}

function send(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 60_000) // a large file is still being read after click()
}

export async function downloadBackup(key: string) {
  const blob = await getFile(key)
  if (!blob) throw new Error('That snapshot is no longer in this browser.')
  send(blob, `vertex-reality-backup-${takenAt(key).slice(0, 10)}.json`)
}

const dataUrl = (b: Blob) => new Promise<string>((resolve, reject) => {
  const r = new FileReader()
  r.onload = () => resolve(r.result as string)
  r.onerror = () => reject(r.error)
  r.readAsDataURL(b)
})

/**
 * ponytail: restore parses the JSON as one string, which browsers cap near 512 MB. Base64 adds a third,
 * so file contents stop here. Move to a zip if the library outgrows it.
 */
const MAX_FILES = 300 * 1024 * 1024

/** Every record plus the uploaded document files. Returns the names of files that could not be included. */
export async function downloadNow() {
  const taken_at = new Date().toISOString()
  const docs = [...db.documents]
  const parts: BlobPart[] = [JSON.stringify({ version: 3, taken_at, tables: db } satisfies BackupFile).slice(0, -1), ',"files":{']
  const skipped: string[] = []
  let total = 0, sep = ''
  for (const d of docs) {
    const { data } = await supabase.storage.from('documents').download(d.storage_path)
    if (!data || total + data.size > MAX_FILES) { skipped.push(d.name); continue }
    total += data.size
    // Each part is its own Blob, so the whole backup never has to fit in one string here.
    parts.push(new Blob([`${sep}${JSON.stringify(d.storage_path)}:${JSON.stringify(await dataUrl(data))}`]))
    sep = ','
  }
  send(new Blob([...parts, '}}'], { type: 'application/json' }), `vertex-reality-backup-${taken_at.slice(0, 10)}.json`)
  return skipped
}

/** Put back files the backup holds and storage has lost. A file still there is left alone. */
async function restoreFiles(files: unknown, docs: Tables['documents']) {
  if (!files || typeof files !== 'object') return
  for (const d of docs) {
    const url = (files as Record<string, unknown>)[d.storage_path]
    if (typeof url !== 'string' || !url.startsWith('data:')) continue
    const blob = await (await fetch(url)).blob()
    const { error } = await supabase.storage.from('documents').upload(d.storage_path, blob, { contentType: d.mime || 'application/octet-stream' })
    if (error && !/already exists/i.test(error.message)) throw new Error(`Nothing was replaced. Could not restore the file ${d.name}: ${error.message}`)
  }
}

export async function downloadExcelBackup() {
  const XLSX = await import('xlsx')
  const wb = XLSX.utils.book_new()

  for (const table of TABLES) {
    const rows = (db[table] as unknown as Record<string, unknown>[]) || []
    if (!rows || !rows.length) {
      const ws = XLSX.utils.json_to_sheet([])
      XLSX.utils.book_append_sheet(wb, ws, table)
      continue
    }

    // Format complex objects and arrays into JSON strings for spreadsheet representation
    const formattedRows = rows.map(r => {
      const out: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(r)) {
        out[k] = v && typeof v === 'object' ? JSON.stringify(v) : v
      }
      return out
    })

    const ws = XLSX.utils.json_to_sheet(formattedRows)
    XLSX.utils.book_append_sheet(wb, ws, table)
  }

  XLSX.writeFile(wb, `vertex-reality-backup-${new Date().toISOString().slice(0, 10)}.xlsx`)
}

function parseCellValue(val: unknown) {
  if (typeof val !== 'string') return val
  const s = val.trim()
  if ((s.startsWith('{') && s.endsWith('}')) || (s.startsWith('[') && s.endsWith(']'))) {
    try {
      return JSON.parse(s)
    } catch {
      return val
    }
  }
  return val
}

const PERSON_FIELDS = ['assigned_to', 'created_by', 'actor_id', 'raised_by', 'uploaded_by']

/**
 * Write a backup's tables to Supabase, replacing what is there. Profiles are not restored (they belong
 * to Supabase Auth): people in the file are matched to current accounts by email, anyone unknown
 * (e.g. the old demo 'u-owner') becomes the person restoring. Reloads so every screen shows the result.
 */
async function applyRestore(tables: Partial<Tables>, userId: string) {
  const byEmail = new Map(db.profiles.map(p => [p.email.toLowerCase(), p.id]))
  const known = new Set(db.profiles.map(p => p.id))
  const idMap = new Map((tables.profiles ?? []).map(p => [p.id, byEmail.get(String(p.email).toLowerCase()) ?? userId]))
  const remap = (v: unknown) => (typeof v === 'string' && !known.has(v) ? idMap.get(v) ?? userId : v)
  for (const [name, rows] of Object.entries(tables) as unknown as [string, Record<string, unknown>[]][]) {
    if (name === 'profiles' || !Array.isArray(rows)) continue
    for (const r of rows) for (const f of PERSON_FIELDS) if (r[f] != null) r[f] = remap(r[f])
  }
  await takeBackup() // what is about to be replaced; if this browser can't store it, the restore stops here
  await replaceAll(tables)
  location.reload()
}

/**
 * Replace the whole store from a backup file (.json, .xlsx, or single-table .csv).
 */
export async function restoreBackup(file: File, userId: string) {
  const ext = file.name.slice(file.name.lastIndexOf('.')).toLowerCase()

  if (ext === '.xlsx' || ext === '.xls') {
    const XLSX = await import('xlsx')
    const buffer = await file.arrayBuffer()
    const wb = XLSX.read(buffer, { type: 'array' })

    const tables: Partial<Tables> = {}
    for (const sheetName of wb.SheetNames) {
      const normalizedName = sheetName.trim().toLowerCase()
      const matchingTable = TABLES.find(t => t.toLowerCase() === normalizedName)
      if (matchingTable) {
        const rawRows = XLSX.utils.sheet_to_json<Record<string, unknown>>(wb.Sheets[sheetName], { defval: null })
        const parsedRows = rawRows.map(r => {
          const out: Record<string, unknown> = {}
          for (const [k, v] of Object.entries(r)) {
            out[k] = parseCellValue(v)
          }
          return out
        })
        tables[matchingTable] = parsedRows as never
      }
    }

    if (!(tables.pipelines as unknown[])?.length && !(tables.leads as unknown[])?.length && !(tables.properties as unknown[])?.length) {
      throw new Error('This spreadsheet has no recognized CRM sheets (e.g. leads, properties, contacts).')
    }

    return applyRestore(tables, userId)
  }

  if (ext === '.csv') {
    const XLSX = await import('xlsx')
    const text = await file.text()
    const wb = XLSX.read(text, { type: 'string' })
    const firstSheet = wb.SheetNames[0]
    if (!firstSheet) throw new Error('That CSV file has no data in it.')

    const rawRows = XLSX.utils.sheet_to_json<Record<string, unknown>>(wb.Sheets[firstSheet], { defval: null })
    const parsedRows = rawRows.map(r => {
      const out: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(r)) {
        out[k] = parseCellValue(v)
      }
      return out
    })

    // Detect which table this CSV belongs to by filename or columns
    const nameWithoutExt = file.name.replace(/\.[^/.]+$/, '').toLowerCase()
    // Longest match first: "lead_activities.csv" must not be read as "leads".
    const targetTable = [...TABLES].sort((a, b) => b.length - a.length).find(t => t !== 'profiles' && nameWithoutExt.includes(t))

    if (!targetTable) {
      throw new Error(`Cannot detect which table this CSV belongs to. Please name the file after the table (e.g. leads.csv, properties.csv, contacts.csv).`)
    }

    // Only this table is replaced. An empty file would otherwise wipe it.
    if (!parsedRows.length) throw new Error('That CSV file has no rows in it.')
    return applyRestore({ [targetTable]: parsedRows } as Partial<Tables>, userId)
  }

  // Otherwise handle JSON backup
  let parsed: unknown
  try {
    parsed = JSON.parse(await file.text())
  } catch {
    throw new Error('That file is not valid JSON, Excel, or CSV.')
  }
  const tables = (parsed as Partial<BackupFile> | null)?.tables as Record<string, unknown> | undefined
  if (!tables || typeof tables !== 'object') throw new Error('That file is not a Vertex Reality backup.')
  const missing = REQUIRED.filter(t => !Array.isArray(tables[t]))
  if (missing.length) throw new Error(`This backup is missing ${missing.join(', ')}, so it cannot be restored.`)
  if (!(tables.pipelines as unknown[]).length) throw new Error('This backup has no pipelines in it.')

  // Files first: if one fails, the records have not been touched yet.
  await restoreFiles((parsed as Partial<BackupFile>).files, tables.documents as Tables['documents'])
  return applyRestore(tables as Partial<Tables>, userId)
}
