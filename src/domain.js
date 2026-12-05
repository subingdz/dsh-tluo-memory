/**
 * Domain 声明。defineDomain 校验 name/tables 的命名规则并做描述符投影；
 * domainTable 只是 { valueSchema } 的包装，运行期用来在持久边界校验每条记录。
 * 注意：这里不 import @deepseek-ai/dsh-storage-domain，因为单元测试环境下没有该包；
 * 真正的 defineDomain 由宿主在做 `facility.open(spec)` 时消费，spec 本身是纯数据。
 */
import { TABLES, DOMAIN_NAME, DOMAIN_VERSION } from './schema.js'

const UNIT_NAME_RE = /^[a-z0-9_]+$/

/**
 * 与 @deepseek-ai/dsh-storage-domain 的 defineDomain 语义一致（同样的三条校验），
 * 但本包不硬依赖它——宿主 `facility.open(domainSpec)` 只消费纯数据 spec。
 */
export function defineDomainLocal(spec) {
  if (!UNIT_NAME_RE.test(spec.name)) throw new Error(`domain name '${spec.name}' must match ${UNIT_NAME_RE}`)
  if (!Number.isInteger(spec.version) || spec.version < 0) {
    throw new Error(`domain '${spec.name}' version must be a non-negative integer, got ${spec.version}`)
  }
  for (const compat of spec.compatibleVersions ?? []) {
    if (!Number.isInteger(compat) || compat < 0 || compat >= spec.version) {
      throw new Error(`domain '${spec.name}' compatibleVersions entries must be non-negative integers below version ${spec.version}`)
    }
  }
  return spec
}

export function domainTableLocal(valueSchema) {
  return { valueSchema }
}

export const domainSpec = defineDomainLocal({
  name: DOMAIN_NAME,
  version: DOMAIN_VERSION,
  invalidRecords: 'backup-and-skip',
  tables: Object.fromEntries(
    Object.entries(TABLES).map(([name, { valueSchema }]) => [name, domainTableLocal(valueSchema)]),
  ),
})
