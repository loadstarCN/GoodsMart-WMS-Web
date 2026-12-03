<script lang="ts" setup>
import PickingPrintHistory from '~/components/documents/PickingPrintHistory.vue'
import CompactFlow from '~/components/operations/CompactFlow.vue'
const staff=useStaffStore()
const allowed = (permission:string) => !!(staff.refreshed && staff.staffInfo && staff.hasPermission(permission))
const canEdit=computed(()=>!!staff.refreshed && !!staff.staffInfo && !loading.value && !loadError.value && staff.hasPermission('picking_edit'))
const actionBusy=ref(false)
const runAction=async(action:()=>Promise<any>)=>{if(actionBusy.value||submitting.value||!canEdit.value)return;actionBusy.value=true;try{await action()}finally{actionBusy.value=false}}

// 定义页面元数据
definePageMeta({ key: route => route.path });

let loading = ref(true);
const loadError = ref('');
let loadGeneration = 0;
onBeforeUnmount(() => { loadGeneration++ });
const route = useRoute();
const taskId = route.params.id;

const itemData = ref<any>(null);
const currentItem = ref<any>(null);
const activeTab = ref('details');
const { t } = useI18n();
// 商品分类、库位类型存代码，显示译名
const { categoryLabel, locationTypeLabel } = useOptionLabel();
const { bizErrorMessage } = useBizError();
// 批次提交的幂等键与提交锁
const batchKey = useBatchSubmitKey();
const submitting = ref(false);
// 计算属性转换
const dataToPass = computed(() => ({
  current: t('nav.picking'),
  list: [t('nav.warehouse'), t('nav.picking')]
}));


const totalNewPicked = computed<number>(() => {
  return (itemData.value?.dn?.details ?? []) // 空值防御链[1,4](@ref)
    .reduce((sum: number, item: any) => {
      return sum + (Number(item.new_picked_quantity) || 0) // 安全数值转换[3](@ref)
    }, 0)
})


const totalOldPicked = computed<number>(() => {
  return (itemData.value?.dn?.details ?? []) // 空值防御链[1,4](@ref)
    .reduce((sum: number, item: any) => {
      return sum + (Number(item.old_picked_quantity) || 0) // 安全数值转换[3](@ref)
    }, 0)
})


interface SuggestedLocation {
  goods_id: number
  location_id: number
  location: string
  lot_id: number | null
  lot_no: string | null
  quantity: number
}

interface PickingPlan {
  mode: 'suggestion' | 'record'
  rows: SuggestedLocation[]
  shortages: { goods_id: number; quantity: number }[]
}

const plan = ref<PickingPlan | null>(null)
const planError = ref('')
const openTask = computed(() => ['pending', 'in_progress'].includes(itemData.value?.status))
const suggestedLocations = computed(() => {
  const byGoods = new Map<number, SuggestedLocation[]>()
  if (plan.value?.mode !== 'suggestion') return byGoods
  for (const row of plan.value.rows) {
    const locations = byGoods.get(row.goods_id) ?? []
    locations.push(row)
    byGoods.set(row.goods_id, locations)
  }
  return byGoods
})
const shortages = computed(() => new Map(plan.value?.shortages.map(row => [row.goods_id, row.quantity])))

const loadSuggestions = async () => {
  const generation = loadGeneration
  planError.value = ''
  const result = await httpRequest<PickingPlan>(`/api/warehouse/picking/${taskId}/print-plan`, {
    onError: error => {
      if (generation === loadGeneration) planError.value = bizErrorMessage(error)
    },
  })
  if (generation === loadGeneration && openTask.value) plan.value = result
}

const fetchData = async () => {
    const generation = ++loadGeneration;
    plan.value = null;
    planError.value = '';
    loading.value = true; loadError.value = ''; itemData.value = null;
    const data = await httpRequest(`/api/warehouse/picking/${taskId}`, {
        method: 'GET',
        onSuccess: (data) => {
          if (generation !== loadGeneration) return;
          itemData.value = data;
          if (itemData.value?.status !== 'in_progress') {
            return;
          }
          const taskSummary = (itemData.value?.task_details ?? []) 
            .reduce((acc: Record<string, { picked: number}>, item:any) => {
              const goodsId = item?.goods_id; // 可选链防止空值 
              
              // 类型校验防御
              if (typeof goodsId !== 'string' && typeof goodsId !== 'number') return acc;
              
              const current = acc[goodsId] || { picked: 0 }; // 默认值兜底
              const picked = Number(item.picked_quantity) || 0; // 安全数值转换

              acc[goodsId] = {
                picked: current.picked + picked,
              };
              
              return acc;
            }, {});
          // 更新asn.details中的旧数量
          (itemData.value?.dn?.details || []).forEach((item:any) => {
            const goodsId = item.goods_id;
            // 统计task_details中的数据（按goods_id聚合）
            // 使用可选链防止undefined错误
            // 双问号操作符设置默认值
            item.old_picked_quantity = taskSummary[goodsId]?.picked ?? 0;
          });
        },
        onError: (error) => {
            if (generation === loadGeneration) loadError.value = bizErrorMessage(error);
        },
        onFinally: () => {
            if (generation === loadGeneration) loading.value = false;
        }
    })
    if (generation === loadGeneration && openTask.value) await loadSuggestions();
    return data;
};



const overLocationStock = (row: { new_picked_quantity?: number; location_available_quantity?: number }) =>
  row.location_available_quantity != null && Number(row.new_picked_quantity) > row.location_available_quantity;

const addPickedQTY = (item:any) => {
    const remaining = Math.max(
      0,
      Number(item.quantity || 0)
        - Number(item.picked_quantity || 0)
        - Number(item.old_picked_quantity || 0),
    );
    const locationAvailable = Number(item.location_available_quantity);
    item.new_picked_quantity = Number.isFinite(locationAvailable)
      ? Math.min(remaining, Math.max(locationAvailable, 0))
      : remaining;
};

const resetTask = () => {
    (itemData.value?.dn?.details || []).forEach((item:any) => {
        item.new_picked_quantity = undefined;
        if (item.location_available_quantity != null) {
            delete item.location_available_quantity;
            delete item.location;
            delete item.location_id;
            delete item.lot_id;
            delete item.lot_no;
        }
    });
};

const saveTask = async () => {
  if(!canEdit.value||actionBusy.value)return;
  if (invalidTaskEntries('picking', itemData.value?.dn?.details || [])) { showToast(t('error.check-quantities'), 'error'); return; }
  const selectedItems = (itemData.value?.dn?.details ?? []).filter(
    (item: any) => (Number(item?.new_picked_quantity) || 0) > 0,
  );
  if (selectedItems.length === 0) {
    showToast(t('error.empty-items'), 'error');
    return;
  }
  if (selectedItems.some((item: any) => !item?.location_id)) {
    showToast(t('error.picking-location-required'), 'error');
    return;
  }

  const details = selectedItems
    .map((item: any) => {
      // 检查 new_picked_quantity 是否超过可用库存
      const available = Math.max(0, 
        (Number(item?.quantity) || 0) - 
        (Number(item?.picked_quantity) || 0) -
        (Number(item?.old_picked_quantity) || 0)
      );
      const newPicked = Number(item?.new_picked_quantity) || 0;

      if (newPicked > available) {
        showToast(t('error.check-quantities'), 'error');
        return null; // 标记无效条目
      }
      if (
        Number.isFinite(Number(item?.location_available_quantity))
        && newPicked > Number(item.location_available_quantity)
      ) {
        showToast(t('error.picking-location-stock'), 'error');
        return null;
      }

      return {
        goods_id: item?.goods_id ?? null,
        picked_quantity: newPicked,
        location_id: item?.location_id ?? null,
        lot_id: item?.lot_id ?? null,
      };
    })
    .filter(Boolean) // 移除被标记为null的无效条目
    .filter((item: any) => {
      // 同时满足三个条件才保留条目
      return (
        item.goods_id != null &&
        item.location_id &&
        item.picked_quantity !== 0
      );
    });

  // 组合请求参数（保持原逻辑不变）
  const payload = {
    details
  };
  if (payload.details.length !== selectedItems.length) {
    return;
  }
  if (submitting.value) return;

  submitting.value = true;
  let done = false;
  let replayMismatch = false;
  try {
    const data = await httpRequest(`/api/warehouse/picking/${taskId}/batches/`, {
        method: 'POST',
        // 幂等键：失败后重试沿用同一个（上次其实已成功时后端返回 200 + 已有批次），成功后清掉
        body: { ...payload, client_batch_id: batchKey.take() },
        onSuccess: () => {
            done = true;
        },
        onError: (error) => {
            replayMismatch = batchKey.isReplayMismatch(error);
            showToast(bizErrorMessage(error), 'error')
        }
    })
    // 成功（201 新建 / 200 重放）：清掉幂等键，重新读取并清空录入后才解除提交锁（免得旧录入被再提交一次）
    if (done) {
        batchKey.clear();
        await fetchData();
        resetTask();
        showToast(t('action-results.success'), 'success')
    }
    // 16121：这次提交此前已按不同的内容处理过，换新的幂等键，重新读取并清空录入，让用户核对后再录
    if (replayMismatch) {
        batchKey.clear();
        await fetchData();
        resetTask();
    }
    return data;
  } finally {
    submitting.value = false;
  }
};

const processTask = async () => {
    const data = await httpRequest(`/api/warehouse/picking/${taskId}/process/`, {
        method: 'PUT',
        onSuccess: async(data) => {
            itemData.value = data;
            showToast(t('action-results.task-start-process'), 'success')
            await fetchData();
        },
        onError: (error) => {
            showToast(error.message, 'error')
        }
    })
    return data;   
};


const completeTask = async () => {
  // 检查是否存在未保存的有效分拣数据
    const data = await httpRequest(`/api/warehouse/picking/${taskId}/complete/`, {
        method: 'PUT',
        onSuccess: (data) => {
            itemData.value = data;
            showToast(t('action-results.task-complete'), 'success')
        },
        onError: (error) => {
            showToast(error.message, 'error')
        }
    })
    return data;   
};

const hasUnsavedChanges = computed(() => hasTaskEntry(itemData.value?.dn?.details || [], ['new_picked_quantity']))
useUnsavedForm(() => hasUnsavedChanges.value, () => submitting.value || actionBusy.value)


function completeFn() {

  // 强制获取最新计算值
  if (hasUnsavedChanges.value) {
    showToast(t('action-results.task-save-changes-before-complete'), 'error');
    return;
  }

  // 使用封装的确认对话框
  showConfirm(
    t('action-results.complete-confirm-title'),
    t('action-results.complete-confirm', { entity: t('picking.entity') }),
    t('button.confirm'),
    t('button.cancel'),
  ).then((confirmed) => {
    if (confirmed) {
      // 执行完成任务
      runAction(completeTask)
    }
  });
}



const isLoading = ref(false);
const locationError = ref('');
let locationGeneration = 0;
onBeforeUnmount(() => { locationGeneration++ });
const selectedLocation = ref<any>(null);
const locationSelectedOptions = ref<any[]>([]);
const nameWithQuantity = (({ location,quantity,lot_no,expiry_date }: any) => {
  return `[${locationTypeLabel(location.location_type)}] ${location.code} (${quantity})${lot_no ? ' / '+lot_no : ''}${expiry_date ? ' / '+expiry_date : ''}`
})
const fetchLocationData = async (goods_id: number, targetRef: Ref<any[]>) => {
  if (!goods_id || !canEdit.value) return;
  const generation = ++locationGeneration;
  targetRef.value = [];
  selectedLocation.value = null;
  locationError.value = '';
  isLoading.value = true;
  
  const data = await httpRequest<PaginationData>('/api/warehouse/goods/locations/', {
    method: 'GET',
    // 只能从标准库位拣货（破损 / 退货库位的货提交时后端会拒：400 16162）：只请求标准库位
    params: {warehouse_id:itemData.value.dn?.warehouse_id, all: true, goods_id: goods_id, location_type: itemData.value.dn?.stock_source || 'standard' },
    onSuccess: (data) => {
      if (generation !== locationGeneration) return;
      // 库位类型已由后端筛好；数量为 0 的库位记录后端照样返回，这里不列出
      targetRef.value = (data.items ?? []).filter((item: any) => Number(item.quantity) > 0 && (['return_to_supplier','damage_to_supplier'].includes(itemData.value.dn?.dn_type) || item.pickable !== false));
    },
    onError: (error) => { if (generation === locationGeneration) locationError.value = bizErrorMessage(error) },
    onFinally: () => { if (generation === locationGeneration) isLoading.value = false }
  });

  return data;
};


const retryLocations = () => fetchLocationData(currentItem.value?.goods_id, locationSelectedOptions)

const addLocationFn = (item:any) => {
  currentItem.value = item;
  selectedLocation.value = null;
  fetchLocationData(item.goods_id, locationSelectedOptions);
};

const addLocation = (item:any) => {
  if (!selectedLocation.value) {
    showToast(t('goods.validation.location.required'), 'error');
    return;
  }
  item.location_id = selectedLocation.value.location_id;
  item.lot_id = selectedLocation.value.lot_id;
  item.lot_no = selectedLocation.value.lot_no;
  item.location = selectedLocation.value.location;
  item.location_available_quantity = Number(selectedLocation.value.quantity) || 0;
  if (item.new_picked_quantity == null || item.new_picked_quantity === '') {
    addPickedQTY(item);
  }
  selectedLocation.value = null;
};



// 删除Item
const deleteDetailItem = async (item_id: number) => {
    if (hasUnsavedChanges.value) {
        showToast(t('action-results.save-or-reset-entry'), 'warning')
        return
    }
    const confirm = await showConfirm(t('action-results.delete-confirm-title'), t('action-results.delete-confirm', { entity: t('common.fields.task-details') }),t('button.confirm'),t('button.cancel'));
    if (confirm) {
        await httpRequest(`/api/warehouse/picking/${taskId}/details/${item_id}`, {
            method: 'DELETE',
            onSuccess: async() => {
                showToast(t('action-results.success'), 'success')
                await fetchData();                
            },
            onError: (error) => {
                showToast(error.message, 'error')
            }
        })
    }
}
onMounted(async() => {
  await fetchData();
});

const saved=(row:any)=>(itemData.value?.task_details||[]).filter((line:any)=>line.goods_id===row.goods_id).reduce((sum:number,line:any)=>sum+Number(line.picked_quantity||0),0)
const savedLocations = (row: any) => {
  const locations = new Map<string, { code: string; quantity: number }>();
  for (const line of itemData.value?.task_details || []) {
    if (line.goods_id !== row.goods_id) continue;
    const key = `${line.location_id}:${line.lot_id ?? 0}`;
    const entry = locations.get(key) || { code: `${line.location?.code || `#${line.location_id}`}${line.lot_no ? ' / '+line.lot_no : ''}`, quantity: 0 };
    entry.quantity += Number(line.picked_quantity || 0);
    locations.set(key, entry);
  }
  return [...locations.values()];
};
const locationOpen=ref(false)
const locationValue=computed({get:()=>selectedLocation.value?.id??null,set:value=>{selectedLocation.value=locationSelectedOptions.value.find(row=>row.id===value)||null}})
const chooseLocation=(row:any)=>{if(!canEdit.value||submitting.value||actionBusy.value)return;locationSelectedOptions.value=[];addLocationFn(row);locationOpen.value=true}
const confirmLocation=()=>{if(!canEdit.value||isLoading.value||locationError.value||!selectedLocation.value)return;addLocation(currentItem.value);locationOpen.value=false}
watch(locationOpen, open => { if(!open){locationGeneration++;isLoading.value=false;selectedLocation.value=null} })
const narrow = ref(false)
let narrowQuery: MediaQueryList | undefined
const updateWidth = () => { narrow.value = narrowQuery?.matches ?? false }
onMounted(() => {
  narrowQuery = window.matchMedia('(max-width: 800px)')
  updateWidth()
  narrowQuery.addEventListener('change', updateWidth)
})
onBeforeUnmount(() => narrowQuery?.removeEventListener('change', updateWidth))

const goodsColumns = computed(() => {
  const location = { key: 'location', label: t('nav.location') }
  const goods = { key: 'goods', label: t('nav.goods'), wrap: true }
  return [
    ...(narrow.value ? [goods, location] : [location, goods]),
    { key: 'quantity', label: t('common.quantities.expected'), type: 'qty' as const },
    { key: 'processed', label: t('common.quantities.picked'), type: 'qty' as const },
    { key: 'entry', label: t('operations.ui.this-entry') },
  ]
})
useHead({title:()=>`PICK-${taskId}`})
</script>
<template><div class="w-picking-detail w-scope"><header><nav><NuxtLink class="w-sort-muted" to="/picking">{{t('nav.picking')}}</NuxtLink><span>/</span><span>PICK-{{taskId}}</span></nav><div class="w-sort-heading"><h1>PICK-{{taskId}}</h1><WStatus v-if="itemData" :tone="itemData.status==='completed'?'ok':itemData.status==='in_progress'?'warn':'none'">{{t('common.status.'+itemData.status.replaceAll('_','-'))}}</WStatus><NuxtLink v-if="itemData" :to="'/picking/route/'+taskId" class="w-sort-link">{{t('pick-route.title')}}</NuxtLink><NuxtLink v-if="itemData" :to="'/picking/print/'+taskId" class="w-sort-link">{{t('button.print-to-pdf')}}</NuxtLink></div><div v-if="itemData" class="w-sort-meta"><NuxtLink v-if="allowed('dn_read')" class="w-sort-link" :to="'/dn/detail/'+itemData.dn_id">DN-{{itemData.dn_id}}</NuxtLink><span v-else>DN-{{itemData.dn_id}}</span><span>{{itemData.dn?.recipient?.name}}</span><span>{{$dayjs(itemData.started_at,undefined,itemData)}}</span></div></header><CompactFlow v-if="itemData" :key="itemData.status" :document-id="itemData.dn_id" kind="dn" current="picking" /><PickingPrintHistory v-if="itemData" :records="itemData.print_requests||[]" :document="itemData"/><WAlert v-if="loadError" tone="block" :title="loadError"><template #actions><WButton @click="fetchData">{{t('dn.list.retry')}}</WButton></template></WAlert><WCard v-if="loading&&!itemData"><WEmptyState :title="t('common.status.loading')" /></WCard><div v-if="itemData" class="w-sort-layout"><div class="w-sort-main"><WCard flush><div class="w-sort-section"><div class="w-sort-section-heading"><h2>{{t('nav.goods')}} <small>{{itemData.dn?.details?.length}}</small></h2><span>{{t('common.quantities.picked')}} <strong>{{itemData.total_picked_quantity}}</strong> / {{itemData.expected_quantity}}</span></div><progress :value="itemData.total_picked_quantity" :max="Math.max(1,itemData.expected_quantity)" :aria-label="t('operations.ui.progress')" /></div>
      <WAlert v-if="openTask && planError" tone="warn" :title="t('pick-print.suggestion')">
        {{ planError }}
        <template #actions><WButton @click="loadSuggestions">{{ t('dn.list.retry') }}</WButton></template>
      </WAlert>
      <WTable :class="{ 'picking-cards': narrow }" :columns="goodsColumns" :rows="itemData.dn?.details||[]" inset><template #cell-goods="{row}"><GoodsIdentity :goods="row.goods"><NuxtLink v-if="allowed('goods_read')" class="w-sort-goods" :to="'/goods/detail/'+row.goods_id">{{row.goods?.name}}</NuxtLink><span v-else class="w-sort-goods">{{row.goods?.name}}</span><span class="w-sort-sub">{{row.goods?.code}}</span><span class="w-sort-sub">{{row.remark}}</span></GoodsIdentity></template>
        <template #cell-quantity="{column, display}">
          <span v-if="narrow" class="pick-field-label">{{ column.label }}</span>
          <span :class="{ 'w-table__faint': display.muted }">{{ display.text }}</span>
        </template>
        <template #cell-processed="{row, column}">
          <span v-if="narrow" class="pick-field-label">{{ column.label }}</span>{{ saved(row) }}
        </template>
        <template #cell-entry="{row, column}">
          <span v-if="narrow" class="pick-field-label">{{ column.label }}</span><WInput v-if="itemData.status==='in_progress'&&canEdit" v-model.number="row.new_picked_quantity" type="number" min="0" step="1" size="sm" align="right" :max="row.location_available_quantity"
            :invalid="overLocationStock(row)" :aria-describedby="overLocationStock(row) ? 'pick-stock-' + row.id : undefined"
            :aria-label="row.goods?.code+' '+t('operations.ui.this-entry')" :disabled="submitting||actionBusy" /><span v-else>—</span>
          <span v-if="overLocationStock(row)" :id="'pick-stock-' + row.id" class="w-sort-sub pick-stock-error" role="status">
            {{ t('error.pick-location-available', { count: row.location_available_quantity }) }}
          </span>
        </template><template #cell-location="{ row }">
          <span v-if="narrow" class="pick-field-label">{{ t('nav.location') }}</span>
          <div class="w-location-action">
            <div>
              <span v-if="row.location" class="w-location-code">{{ row.location.code }}<template v-if="row.lot_no"> / {{ row.lot_no }}</template></span>
              <component :is="narrow ? 'details' : 'div'" v-if="savedLocations(row).length">
                <summary v-if="narrow" class="w-sort-sub">{{ t('operations.ui.picking-records') }}</summary>
                <span v-for="location in savedLocations(row)" :key="location.code" class="w-sort-sub">
                  {{ t('common.quantities.picked') }} · {{ location.code }} × {{ location.quantity }}
                </span>
              </component>
              <template v-if="openTask && !row.location">
                <template v-if="suggestedLocations.has(row.goods_id)">
                  <span class="w-sort-sub">{{ t('pick-print.suggestion') }}</span>
                  <div v-for="line in suggestedLocations.get(row.goods_id)" :key="line.location_id + ':' + line.lot_id" class="w-location-code">
                    {{ line.location }}<template v-if="line.lot_no"> / {{ line.lot_no }}</template> × {{ line.quantity }}
                  </div>
                </template>
                <span v-if="shortages.has(row.goods_id)" class="w-sort-sub w-sort-warning">
                  {{ t('pick-print.shortage') }} ({{ shortages.get(row.goods_id) }})
                </span>
                <span v-if="!plan && !planError" class="w-sort-sub">{{ t('common.status.loading') }}</span>
              </template>
              <span v-if="!row.location && !savedLocations(row).length && (!openTask || (plan && !suggestedLocations.has(row.goods_id) && !shortages.has(row.goods_id)))">—</span>
            </div>
            <WButton v-if="canEdit && itemData.status === 'in_progress'" size="sm" :disabled="submitting || actionBusy" @click="chooseLocation(row)">{{ t('operations.ui.select-location') }}</WButton>
          </div>
        </template></WTable><footer v-if="canEdit"><WButton v-if="itemData.status==='pending'" variant="primary" :loading="actionBusy" @click="runAction(processTask)">{{t('button.process')}}</WButton><template v-if="itemData.status==='in_progress'"><span class="w-sort-sub">{{t('operations.ui.this-entry')}} {{totalNewPicked}}</span><WButton :disabled="submitting||actionBusy" @click="resetTask">{{t('button.reset')}}</WButton><WButton :disabled="!hasUnsavedChanges||actionBusy" :loading="submitting" @click="saveTask">{{t('button.save')}}</WButton><WButton variant="primary" :disabled="hasUnsavedChanges||submitting" :loading="actionBusy" @click="completeFn">{{t('button.complete')}}</WButton></template></footer></WCard></div><aside><WCard><h3>{{t('nav.DN')}}</h3><dl><dt>{{t('nav.recipient')}}</dt><dd>{{itemData.dn?.recipient?.name}}</dd><dt>{{t('dn.fields.order-no')}}</dt><dd>{{itemData.dn?.order_number||'—'}}</dd><dt>{{t('nav.warehouse')}}</dt><dd>{{itemData.dn?.warehouse?.name}}</dd><dt>{{t('common.fields.remark')}}</dt><dd>{{itemData.dn?.remark||'—'}}</dd></dl></WCard><WCard><h3>{{t('operations.ui.picking-records')}} <small>{{itemData.batches?.length||0}}</small></h3><ol class="w-sort-records"><li v-for="batch in itemData.batches" :key="batch.id"><strong>#{{batch.id}}</strong><span class="w-sort-sub">{{$dayjs(batch.operation_time,'MM/DD HH:mm',itemData)}} · {{batch.operator?.user_name}}</span><div v-for="line in batch.details" :key="line.id" class="w-sort-record-line"><span>{{line.goods?.name}}<span class="w-sort-sub">{{line.location?.code || (line.location_id ? '#'+line.location_id : '—')}}<template v-if="line.lot_no"> / {{line.lot_no}}</template></span></span><span>{{line.picked_quantity}}</span><WButton v-if="canEdit&&itemData.status==='in_progress'" icon="trash" icon-only variant="danger" size="sm" :aria-label="t('button.delete')" :disabled="actionBusy||submitting" @click="runAction(()=>deleteDetailItem(line.id))" /></div></li></ol></WCard><WCard><h3>{{t('operations.ui.status-records')}}</h3><ol class="w-sort-records"><li v-for="log in itemData.status_logs" :key="log.id"><span class="w-sort-sub">{{$dayjs(log.changed_at,'MM/DD HH:mm',itemData)}} · {{log.operator?.user_name}}</span>{{t('common.status.'+String(log.new_status).replaceAll('_','-'))}}</li></ol></WCard></aside></div><WModal v-model:open="locationOpen" :title="t('operations.ui.select-location')"><WAlert v-if="locationError" tone="block" :title="locationError"><template #actions><WButton @click="retryLocations">{{t('dn.list.retry')}}</WButton></template></WAlert><WCombobox v-model="locationValue" :options="locationSelectedOptions.map(row=>({value:row.id,label:nameWithQuantity(row)}))" :loading="isLoading" :aria-label="t('nav.location')" /><template #footer><WButton @click="locationOpen=false">{{t('button.cancel')}}</WButton><WButton variant="primary" :disabled="!selectedLocation||isLoading" @click="confirmLocation">{{t('button.confirm')}}</WButton></template></WModal></div></template>
<style scoped>
.w-location-action{display:flex;align-items:center;gap:12px;min-height:28px}
.w-location-code{font-weight:500;font-variant-numeric:tabular-nums;white-space:nowrap}
.w-location-action :deep(.w-btn:not(:disabled)){flex:none;color:var(--w-link);border-color:var(--w-sel-line);background:var(--w-sel-soft);box-shadow:none}
.w-location-action :deep(.w-btn:focus-visible){box-shadow:var(--w-focus-ring)}
.w-location-action :deep(.w-btn:hover:not(:disabled)){border-color:var(--w-sel);background:var(--w-sel-soft)}

.w-picking-detail{display:flex;flex-direction:column;gap:24px}.w-picking-detail header{display:flex;flex-direction:column;gap:8px}.w-picking-detail nav{display:flex;gap:8px;color:var(--w-text-2);font-size:13px;line-height:20px}.w-sort-muted{color:var(--w-text-3);text-decoration:none}.w-sort-heading{display:flex;gap:12px;align-items:center}.w-sort-heading h1{margin:0;font-size:24px;line-height:32px;font-weight:600}.w-sort-meta{display:flex;flex-wrap:wrap;gap:4px 24px;font-size:13px;color:var(--w-text-3)}.w-sort-link{color:var(--w-link);text-decoration:none}.w-sort-layout{display:grid;grid-template-columns:minmax(0,1fr) 300px;gap:16px;align-items:start}.w-sort-main,.w-sort-layout aside{min-width:0;display:flex;flex-direction:column;gap:16px}.w-sort-section{padding:16px 24px;display:flex;flex-direction:column;gap:12px}.w-sort-section-heading{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:baseline;gap:8px;font-size:13px}.w-picking-detail h2{margin:0;font-size:16px;line-height:24px;font-weight:600}.w-picking-detail small{font-size:13px;font-weight:400;color:var(--w-text-3)}.w-sort-section progress{width:100%;height:6px;border:0;border-radius:6px;overflow:hidden}.w-sort-section progress::-webkit-progress-bar{background:#EDEFF3}.w-sort-section progress::-webkit-progress-value{background:#7855FE}.w-sort-main :deep(.w-table){min-width:780px}.w-sort-main :deep(.w-table td){padding-top:14px;padding-bottom:14px;vertical-align:top}.w-sort-main :deep(.w-input){min-width:64px;max-width:88px}.w-sort-goods{color:var(--w-text-1);font-size:14px;font-weight:500;text-decoration:none}.w-sort-sub{display:block;font-size:12px;line-height:18px;color:var(--w-text-3);margin-top:4px}.w-sort-warning{color:#B87400}.w-sort-main footer{display:flex;align-items:center;justify-content:flex-end;gap:8px;flex-wrap:wrap;padding:16px 24px;border-top:1px solid var(--w-border)}.w-sort-main footer>span{margin-right:auto}.w-sort-layout aside :deep(.w-card__body){padding:16px 20px 20px}.w-sort-layout h3{margin:0 0 10px;font-size:14px;line-height:22px;font-weight:600}.w-sort-layout dl{display:grid;grid-template-columns:72px minmax(0,1fr);gap:6px;font-size:13px;line-height:20px;margin:0}.w-sort-layout dt{color:var(--w-text-3);font-weight:400}.w-sort-layout dd{margin:0;overflow-wrap:anywhere}.w-sort-records{list-style:none;margin:0;padding:0}.w-sort-records li{padding:12px 0;border-top:1px solid var(--w-line);font-size:13px}.w-sort-record-line{display:flex;align-items:center;gap:8px;justify-content:space-between;font-size:12px;margin-top:6px}.w-sort-record-line>span:first-child{flex:1;min-width:0}@media(max-width:1100px){.w-sort-layout{grid-template-columns:minmax(0,1fr)}}

.pick-stock-error { color: var(--w-bad-text); white-space: normal; }
.pick-field-label { display: block; color: var(--w-text-2); font-size: 12px; margin-bottom: 4px; }
@media (max-width: 800px) {
  .w-sort-heading, .w-location-action { flex-wrap: wrap; }
  .w-location-action summary { display: list-item; cursor: pointer; }
  .w-location-code { white-space: normal; overflow-wrap: anywhere; }
  .w-sort-main :deep(.picking-cards .w-table) { display: block; min-width: 0; }
  .picking-cards :deep(thead), .picking-cards :deep(colgroup) { display: none; }
  .picking-cards :deep(tbody) { display: block; }
  .picking-cards :deep(tbody tr) {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 12px;
    padding: 16px;
    border-top: 1px solid var(--w-line);
  }
  .w-sort-main .picking-cards :deep(.w-table td) {
    display: block;
    min-width: 0;
    height: auto;
    padding: 0;
    border: 0;
    text-align: start;
    white-space: normal;
    overflow-wrap: anywhere;
  }
  .picking-cards :deep(td:nth-child(-n+2)) { grid-column: 1 / -1; }
  .picking-cards :deep(.w-input) { min-width: 0; }
}
</style>
