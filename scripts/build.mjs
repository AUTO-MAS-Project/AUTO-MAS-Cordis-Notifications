import { cp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const root = fileURLToPath(new URL('../', import.meta.url))
const workspace = join(root, 'plugins')
const write = async (path, contents) => { await mkdir(dirname(path), { recursive: true }); await writeFile(path, contents) }
const extension = /(['"])(\.\.?\/[^'"\r\n]+?\.ts)\1/gu

async function build(id) {
  const plugin = join(workspace, id)
  const sourceRoot = join(plugin, 'src')
  const dist = join(plugin, 'dist')
  const shared = join(root, 'shared')
  const entry = join(sourceRoot, 'index.ts')
  const done = new Set()
  const output = path => {
    if (path.startsWith(sourceRoot + sep)) return join(dist, relative(sourceRoot, path)).replace(/\.ts$/, '.js')
    if (path.startsWith(shared + sep)) return join(dist, 'shared', relative(shared, path)).replace(/\.ts$/, '.js')
    throw new Error('Source outside the plugin workspace: ' + path)
  }
  async function compile(path) {
    if (done.has(path)) return
    done.add(path)
    const code = await readFile(path, 'utf8')
    const target = output(path)
    const compiled = ts.transpileModule(code, { fileName: path, compilerOptions: {
      target: ts.ScriptTarget.ES2024, module: ts.ModuleKind.ESNext, verbatimModuleSyntax: true,
    } }).outputText
    const dependencies = new Set()
    await write(target, compiled.replace(extension, (_, quote, specifier) => {
      const dependency = resolve(dirname(path), specifier)
      dependencies.add(dependency)
      const link = relative(dirname(target), output(dependency)).split(sep).join('/')
      return quote + (link.startsWith('.') ? link : './' + link) + quote
    }))
    for (const dependency of dependencies) await compile(dependency)
  }
  await rm(dist, { recursive: true, force: true })
  await compile(entry)
  const sources = await readdir(sourceRoot, { withFileTypes: true })
  for (const item of sources) if (item.isDirectory() && item.name === 'assets') {
    await cp(join(sourceRoot, item.name), join(dist, item.name), { recursive: true })
  }
  await cp(join(root, 'LICENSE'), join(dist, 'LICENSE'))
  const metadata = JSON.parse(await readFile(join(plugin, 'package.json'), 'utf8'))
  const client = metadata.autoMas.views?.length ? 'index' : undefined
  if (client) {
    const { build: viteBuild } = await import('vite')
    const { default: vue } = await import('@vitejs/plugin-vue')
    await viteBuild({ root: plugin, base: './', configFile: false, logLevel: 'warn', publicDir: false, plugins: [vue()],
      define: { 'process.env.NODE_ENV': JSON.stringify('production') }, build: {
        emptyOutDir: true, outDir: join(dist, 'client'), license: { fileName: 'THIRD-PARTY-LICENSES.md' },
        lib: { entry: join(plugin, 'client', client + '.ts'), formats: ['es'], fileName: () => client + '.js', cssFileName: 'style' },
      } })
  }
  console.log('Built ' + metadata.name + '@' + metadata.version)
}

for (const id of process.argv.length > 2 ? process.argv.slice(2) : await readdir(workspace)) {
  if (!/^[a-z][a-z0-9-]*$/.test(id)) throw new Error('Invalid plugin ID: ' + id)
  await build(id)
}
