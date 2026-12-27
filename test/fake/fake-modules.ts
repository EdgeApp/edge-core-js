import Module from 'module'

interface Loader {
  _cache: { [filename: string]: unknown }
  _load: (
    request: string,
    parent: { filename: string } | undefined,
    ...rest: unknown[]
  ) => unknown
}

/**
 * Loads a source file with some of its imports replaced.
 * Use this for packages like `react-native`, which this repo does not install.
 * Files that import a fake do not stay in the module cache,
 * so each caller only sees its own fakes.
 */
export function requireWithFakes<T>(
  path: string,
  fakes: { [request: string]: unknown }
): T {
  const loader = Module as unknown as Loader
  const originalLoad = loader._load
  const users = [path]
  loader._load = function (request, parent, ...rest) {
    if (fakes[request] != null) {
      if (parent != null) users.push(parent.filename)
      return fakes[request]
    }
    return originalLoad.call(this, request, parent, ...rest)
  }
  try {
    return require(path)
  } finally {
    loader._load = originalLoad
    for (const user of users) Reflect.deleteProperty(loader._cache, user)
  }
}
