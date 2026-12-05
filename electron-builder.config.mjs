import { existsSync } from 'node:fs'
import { join } from 'node:path'

const localElectronDist = join(process.cwd(), 'node_modules', 'electron', 'dist')
const useLocalElectronDist =
  process.platform === 'win32' && process.arch === 'x64' && existsSync(localElectronDist)

/** @type {import('electron-builder').Configuration} */
export default {
  appId: 'com.p2pmultiplegroups.desktop',
  productName: 'p2p-multiple-groups',
  directories: {
    output: 'dist'
  },
  files: [
    'out/**/*',
    'package.json',
    '!.env',
    '!.env.*',
    {
      from: 'node_modules/@shinyoshiaki/binary-data/src/node_modules',
      to: 'node_modules/@shinyoshiaki/binary-data/src/node_modules',
      filter: ['**/*']
    }
  ],
  asar: true,
  npmRebuild: false,
  ...(useLocalElectronDist ? { electronDist: localElectronDist } : {}),
  win: {
    target: [
      { target: 'portable', arch: ['x64'] },
      { target: 'nsis', arch: ['x64'] }
    ]
  },
  portable: {
    artifactName: '${productName}-${version}-portable.${ext}'
  },
  nsis: {
    oneClick: false,
    allowToChangeInstallationDirectory: true,
    artifactName: '${productName}-${version}-setup.${ext}'
  }
}
