const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const ts = require('typescript')
const vue = require('vue')
const { parse, compileTemplate } = require('@vue/compiler-sfc')

function component(file, exposed, overrides = {}) {
  const source = fs.readFileSync(path.join(__dirname, '../app/components', file), 'utf8')
  const { descriptor, errors } = parse(source)
  assert.deepEqual(errors, [])
  const template = compileTemplate({ source: descriptor.template.content, filename: file, id: file })
  assert.deepEqual(template.errors, [])
  const warehouse = vue.reactive({ currentWarehouse: { id: 1 }, warehouses: [{ id: 1, name: 'Source' }, { id: 2, name: 'Destination' }], fetchWarehouses: async () => {} })
  const route = { query: {} }
  let id = 0
  const sandbox = {
    ...vue, console, exports: {}, defineProps: () => ({ kind: 'transfers' }),
    useI18n: () => ({ t: key => key }),
    useStaffStore: () => ({ refreshed: true, hasPermission: () => true, getCurrentStaffInfo: async () => ({}) }),
    useWarehouseStore: () => warehouse,
    useBizError: () => ({ bizErrorMessage: e => e.message }),
    useRoute: () => route, useRouter: () => ({ replace: async value => { route.query = value.query } }),
    useUnsavedForm: () => {}, useHead: () => {}, onMounted: () => {}, onBeforeUnmount: () => {},
    warehouseHeaders: id => ({ 'X-WAREHOUSE-ID': String(id) }),
    crypto: { randomUUID: () => `stable-request-${++id}` },
    httpRequest: async () => ({ items: [], pages: 1 }),
    ...overrides,
  }
  const code = ts.transpileModule(descriptor.scriptSetup.content + `\nglobalThis.exposed = {${exposed}}`, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText
  vm.runInNewContext(code, sandbox)
  return { ...sandbox.exposed, warehouse, route }
}

test('remote combobox cannot accept an old match during debounce or after clearing the query', async () => {
  const pending = new Map()
  let timer
  const model = vue.ref(null)
  const ui = component('w/WCombobox.vue', 'runSearch,onKeydown,open,filtered,loading', {
    defineModel: () => model, defineEmits: () => () => {}, defineExpose() {},
    useWField: () => null, useId: () => 'combo', useTemplateRef: () => vue.ref(null),
    withDefaults: () => ({
      options: [], minChars: 1, search: query => new Promise(resolve => pending.set(query, resolve)),
    }),
    setTimeout: fn => { timer = fn; return 1 }, clearTimeout() {},
  })
  const enter = () => ui.onKeydown({ key: 'Enter', preventDefault() {} })
  ui.open.value = true
  ui.runSearch('first')
  const first = timer()
  pending.get('first')([{ value: 1, label: 'First' }])
  await first
  await vue.nextTick()
  ui.runSearch('second')
  enter()
  assert.equal(model.value, null)
  const second = timer()
  ui.runSearch('')
  pending.get('second')([{ value: 2, label: 'Second' }])
  await second
  assert.equal(ui.filtered.value.length, 0)
  ui.runSearch('third')
  const third = timer()
  pending.get('third')([{ value: 3, label: 'Third' }])
  await third
  await vue.nextTick()
  ui.onKeydown({ key: 'Enter', isComposing: true })
  assert.equal(model.value, null)
  enter()
  assert.equal(model.value, 3)
})

test('opening a picking task shows planned locations by goods without creating a pick', async () => {
  const task = { status: 'in_progress', dn: { details: [{ goods_id: 10 }, { goods_id: 20 }] }, task_details: [] }
  const rows = [
    { goods_id: 10, location_id: 7, location: 'IN-07', lot_id: null, lot_no: null, quantity: 5 },
    { goods_id: 20, location_id: 7, location: 'IN-07', lot_id: 1, lot_no: 'A', quantity: 1 },
    { goods_id: 20, location_id: 8, location: 'IN-08', lot_id: 2, lot_no: 'B', quantity: 3 },
  ]
  const calls = []
  const ui = component('../pages/picking/detail/[id].vue', 'fetchData,suggestedLocations,shortages,savedLocations,selectedLocation,addLocation,resetTask,overLocationStock', {
    definePageMeta: () => {}, useRoute: () => ({ params: { id: '152' } }),
    useOptionLabel: () => ({}), useBatchSubmitKey: () => ({}),
    httpRequest: async (url, options) => {
      calls.push(url)
      if (url.endsWith('/print-plan')) return { mode: 'suggestion', rows, shortages: [{ goods_id: 20, quantity: 2 }] }
      options.onSuccess(task)
      options.onFinally()
      return task
    },
  })
  await ui.fetchData()
  assert.deepEqual(calls, ['/api/warehouse/picking/152', '/api/warehouse/picking/152/print-plan'])
  assert.deepEqual(Array.from(ui.suggestedLocations.value.get(10), line => line.location), ['IN-07'])
  assert.deepEqual(Array.from(ui.suggestedLocations.value.get(20), line => line.lot_no), ['A', 'B'])
  assert.equal(ui.shortages.value.get(20), 2)
  assert.equal(task.dn.details[0].location_id, undefined)
  assert.equal(task.dn.details[0].new_picked_quantity, undefined)

  const row = task.dn.details[0]
  row.quantity = 10
  row.new_picked_quantity = 3
  const source = { location_id: 7, location: { code: 'IN-07' }, lot_id: 2, quantity: 8 }
  ui.selectedLocation.value = source
  ui.addLocation(row)
  assert.equal(row.new_picked_quantity, 3)
  ui.selectedLocation.value = { ...source, quantity: 2 }
  ui.addLocation(row)
  assert.equal(ui.overLocationStock(row), true)
  ui.resetTask()
  assert.equal(row.location_id, undefined)
  assert.equal(row.lot_id, undefined)
  ui.selectedLocation.value = source
  ui.addLocation(row)
  assert.equal(row.new_picked_quantity, 8)
  ui.resetTask()
  task.status = 'completed'
  task.task_details.push({ goods_id: 10, location_id: 8, location: { code: 'IN-08' }, picked_quantity: 5 })
  await ui.fetchData()
  assert.equal(calls.length, 3)
  assert.equal(ui.suggestedLocations.value.size, 0)
  assert.equal(ui.savedLocations(task.dn.details[0])[0].code, 'IN-08')
})

test('receipt differences count accepted stock and the correction form can record the first rejection', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../app/utils/sortingQuantities.ts'), 'utf8')
  const quantities = {}
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
  } }).outputText, { exports: quantities })
  const line = { id: 3, goods_id: 7, quantity: 10, actual_quantity: 10 }
  const calls = []
  const ui = component('../pages/sorting/detail/[id].vue',
    'itemData,loading,goodsColumns,correctionSnapshot,startCorrection,displayRows,changeCorrection,variance,correctionReason,submitCorrections', {
      require: id => { assert.equal(id, '~/utils/sortingQuantities'); return quantities },
      definePageMeta: () => {}, useRoute: () => ({ params: { id: '5' } }), useOptionLabel: () => ({}),
      useBatchSubmitKey: () => ({ clear() {}, take: () => 'request-1' }),
      useStaffStore: () => ({ refreshed: true, staffInfo: {}, hasPermission: () => true }),
      httpRequest: async (url, options) => { calls.push({ url, body: options.body }); return {} },
    })
  ui.itemData.value = { status: 'completed', warehouse_id: 1, total_rejected_quantity: 0, asn: { details: [line] } }
  ui.loading.value = false
  assert.equal(ui.goodsColumns.value.some(column => column.key === 'rejected'), false)
  ui.correctionSnapshot.value = { bulk_supported: true, corrections: [], rows: [{
    goods_id: 7, lot_id: null, lot_no: null,
    quantities: { sorted_quantity: 10, damage_quantity: 0, rejected_quantity: 0 },
  }] }
  ui.startCorrection()
  assert.equal(ui.goodsColumns.value.some(column => column.key === 'rejected'), true)
  const row = ui.displayRows.value[0]
  ui.changeCorrection(row.correction, 'sorted_quantity', 8)
  ui.changeCorrection(row.correction, 'rejected_quantity', 2)
  assert.equal(ui.variance(row), -2)
  ui.correctionReason.value = 'Two units were refused'
  await ui.submitCorrections()
  assert.equal(calls[0].url, '/api/warehouse/sorting/5/quantity-corrections')
  assert.equal(calls[0].body.rows[0].after.rejected_quantity, 2)
  ui.itemData.value.asn.details[0].actual_quantity = 8
  ui.itemData.value.asn.details[0].rejected_quantity = 2
  assert.equal(ui.variance(ui.displayRows.value[0]), -2)
  assert.equal(quantities.receiptDifferences(ui.itemData.value.asn.details).get(7).quantity, -2)
})

test('inventory capacity volumes preserve six decimals from the API and distinguish zero from unknown', () => {
  const { number } = component('reports/InventoryCapacity.vue', 'number', {
    useI18n: () => ({ t: key => key, locale: vue.ref('zh-CN') }),
  })
  assert.equal(number(0.000363), '0.000363')
  assert.equal(number(0.000001), '0.000001')
  assert.equal(number(1.25), '1.25')
  assert.equal(number(0), '0')
  assert.equal(number(null), '—')
})

test('uncertain responses reuse the same operation ID; changed quantities use a new ID', async () => {
  const requests = []
  const ui = component('operations/StockOperations.vue', 'submit,busy', {
    httpRequest: async (url, options) => { requests.push({ url, ...options }); options.onError({ message: 'Connection interrupted' }); return null },
  })
  await ui.submit('/api/warehouse/transfer/orders/1/receive', { reason: 'Receive', lines: [{ id: 1, quantity: 2 }] }, 2)
  await ui.submit('/api/warehouse/transfer/orders/1/receive', { reason: 'Receive', lines: [{ id: 1, quantity: 2 }] }, 2)
  await ui.submit('/api/warehouse/transfer/orders/1/receive', { reason: 'Receive', lines: [{ id: 1, quantity: 3 }] }, 2)
  assert.equal(requests[0].body.request_id, requests[1].body.request_id)
  assert.notEqual(requests[1].body.request_id, requests[2].body.request_id)
  assert.equal(requests[0].headers['X-WAREHOUSE-ID'], '2')
  assert.equal(ui.busy.value, false)
})

test('source operators dispatch and destination operators receive', async () => {
  const ui = component('operations/StockOperations.vue', 'selected,canShip,canReceive')
  ui.selected.value = { source_warehouse_id: 1, destination_warehouse_id: 2 }
  assert.equal(ui.canShip.value, true)
  assert.equal(ui.canReceive.value, false)
  ui.warehouse.currentWarehouse.id = 2
  assert.equal(ui.canReceive.value, true)
  assert.equal(ui.canShip.value, false)
  await vue.nextTick()
})

test('a stale list response cannot replace the latest page', async () => {
  const pending = []
  const ui = component('operations/StockOperations.vue', 'load,docs,page,loading', {
    httpRequest: () => new Promise(resolve => pending.push(resolve)),
  })
  const first = ui.load()
  ui.page.value = 2
  const second = ui.load()
  pending[1]({ items: [{ id: 2 }], pages: 2 })
  await second
  pending[0]({ items: [{ id: 1 }], pages: 2 })
  await first
  assert.equal(ui.docs.value[0].id, 2)
  assert.equal(ui.loading.value, false)
})

test('stock ledger links can open an older document outside the current list page', async () => {
  const ui = component('operations/StockOperations.vue', 'load,selected,operation', {
    useRoute: () => ({ query: { id: '45' } }),
    httpRequest: async url => url.endsWith('/45') ? { id: 45, lines: [{ id: 90 }] } : { items: [], pages: 1 },
  })
  await ui.load()
  assert.equal(ui.selected.value.id, 45)
  assert.equal(ui.operation.line_id, 90)
})

test('closing lot control preserves the reason until the user confirms discarding it', async () => {
  let confirmed = false
  const model = vue.ref(true)
  const ui = component('goods/LotControl.vue', 'setOpen,reason,open', {
    defineProps: () => ({ goodsId: 1, lot: { id: 2 } }),
    defineModel: () => model, defineEmits: () => () => {},
    showConfirm: async () => confirmed,
  })
  ui.reason.value = 'Inspection note in progress'
  await ui.setOpen(false)
  assert.equal(ui.open.value, true)
  assert.equal(ui.reason.value, 'Inspection note in progress')
  confirmed = true
  await ui.setOpen(false)
  assert.equal(ui.open.value, false)
})
