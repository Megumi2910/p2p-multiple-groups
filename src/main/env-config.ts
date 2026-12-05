import { dirname, resolve } from 'node:path'

export interface LoadRuntimeEnvOptions {
  isPackaged: boolean
  execPath?: string
  portableExecutableDir?: string
  cwd?: string
  loadEnvFile?: (path?: string) => void
}

export function getCandidateEnvPaths(options: LoadRuntimeEnvOptions): string[] {
  const cwd = options.cwd || process.cwd()
  const candidates: string[] = []

  if (options.isPackaged) {
    if (typeof options.portableExecutableDir === 'string' && options.portableExecutableDir.trim().length > 0) {
      candidates.push(resolve(options.portableExecutableDir.trim(), '.env'))
    }
    if (typeof options.execPath === 'string' && options.execPath.trim().length > 0) {
      candidates.push(resolve(dirname(options.execPath.trim()), '.env'))
    }
  }

  candidates.push(resolve(cwd, '.env'))

  const seen = new Set<string>()
  const unique: string[] = []
  for (const candidate of candidates) {
    const key = process.platform === 'win32' ? candidate.toLowerCase() : candidate
    if (!seen.has(key)) {
      seen.add(key)
      unique.push(candidate)
    }
  }

  return unique
}

export function loadRuntimeEnvFiles(options: LoadRuntimeEnvOptions): void {
  const loader = options.loadEnvFile ?? process.loadEnvFile?.bind(process)
  if (typeof loader !== 'function') return

  for (const envPath of getCandidateEnvPaths(options)) {
    try {
      loader(envPath)
    } catch {
      // ignore missing or unreadable .env candidate
    }
  }
}
