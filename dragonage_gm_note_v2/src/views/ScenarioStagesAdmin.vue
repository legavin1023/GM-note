<template>
  <section class="stage-admin">
    <h1>시나리오 순서 관리</h1>
    <p>순서를 이동하거나 새 시나리오를 추가한 뒤 저장하세요. 연결된 팀 진행도와 시나리오 데이터도 함께 이동합니다.</p>
    <p v-if="error" role="alert" class="error">{{ error }}</p>
    <p v-if="message" role="status">{{ message }}</p>
    <p v-if="loading">불러오는 중…</p>
    <template v-else>
      <form class="new-stage" @submit.prevent="addStage">
        <label>시나리오 제목 <input v-model.trim="title" required maxlength="200" /></label>
        <label>시기 / 지역 <input v-model.trim="description" maxlength="500" /></label>
        <button :disabled="saving || !title">목록에 추가</button>
      </form>
      <ol>
        <li v-for="(stage, index) in stages" :key="stage.key">
          <div class="stage-text">
            <strong>{{ index + 1 }}. {{ stage.title }}</strong>
            <small>{{ stage.description || '지역 정보 없음' }} · {{ stage.is_active ? '활성' : '비활성' }}</small>
          </div>
          <div class="controls">
            <button type="button" :disabled="saving || index === 0" @click="move(index, index - 1)">위로</button>
            <button type="button" :disabled="saving || index === stages.length - 1" @click="move(index, index + 1)">아래로</button>
            <label>위치 <input type="number" min="1" :max="stages.length" :value="index + 1"
              :disabled="saving" @change="jump(index, $event)" /></label>
          </div>
        </li>
      </ol>
      <div class="actions">
        <button :disabled="saving || !dirty" @click="save">{{ saving ? '저장 중…' : '변경 저장' }}</button>
        <button :disabled="saving" @click="load">다시 불러오기</button>
      </div>
    </template>
  </section>
</template>

<script setup>
import { computed, onMounted, ref } from "vue";
import { supabase } from "@/supabase";

const stages = ref([]);
const original = ref([]);
const title = ref("");
const description = ref("");
const loading = ref(false);
const saving = ref(false);
const error = ref("");
const message = ref("");
let nextKey = 0;
const snapshot = () => stages.value.map(s => s.key);
const dirty = computed(() => JSON.stringify(snapshot()) !== JSON.stringify(original.value.map(s => s.key)));

async function load() {
  if (dirty.value && !window.confirm("저장하지 않은 변경을 버리고 다시 불러올까요?")) return;
  loading.value = true;
  error.value = "";
  try {
    const { data, error: err } = await supabase.from("progress_stages")
      .select("step_number,title,description,is_active").order("step_number");
    if (err) throw err;
    const rows = data.map(s => ({ ...s, key: `old-${s.step_number}` }));
    original.value = rows.map(s => ({ ...s }));
    stages.value = rows;
  } catch (err) {
    error.value = err.message || "목록을 불러오지 못했습니다.";
  } finally { loading.value = false; }
}
function addStage() {
  if (!title.value) return;
  stages.value.push({ key: `new-${++nextKey}`, title: title.value,
    description: description.value, is_active: true });
  title.value = "";
  description.value = "";
  message.value = "목록에 추가했습니다. 위치를 조정하고 저장하세요.";
}
function move(from, to) {
  if (to < 0 || to >= stages.value.length || from === to) return;
  const [stage] = stages.value.splice(from, 1);
  stages.value.splice(to, 0, stage);
  message.value = "";
}
function jump(from, event) {
  const n = Number(event.target.value);
  if (Number.isInteger(n) && n >= 1 && n <= stages.value.length) move(from, n - 1);
  else event.target.value = from + 1;
}
async function save() {
  if (!dirty.value || saving.value) return;
  if (!window.confirm("팀 진행도와 연결 데이터를 포함해 전체 순서를 저장할까요?")) return;
  saving.value = true;
  error.value = "";
  message.value = "";
  try {
    const payload = stages.value.map(s => ({
      old_step: s.step_number ?? null, title: s.title, description: s.description || "", is_active: s.is_active
    }));
    const expected = original.value.map(s => ({ step_number: s.step_number, title: s.title,
      description: s.description, is_active: s.is_active }));
    const { error: err } = await supabase.rpc("admin_reorder_progress_stages", { p_expected: expected, p_stages: payload });
    if (err) throw err;
    // 저장 성공 후 새 번호를 기준으로 다시 읽습니다.
    original.value = stages.value.map((s, i) => ({ ...s, step_number: i + 1 }));
    stages.value = original.value.map(s => ({ ...s }));
    message.value = "순서를 저장했습니다.";
    await load();
  } catch (err) {
    error.value = err.message || "저장하지 못했습니다. DB 설정을 확인하세요.";
  } finally { saving.value = false; }
}
onMounted(load);
</script>

<style scoped>
.stage-admin { max-width: 900px; margin: 2rem auto; padding: 1rem; color: var(--ink); }
.new-stage, .actions, .controls { display: flex; flex-wrap: wrap; gap: .65rem; align-items: center; }
.new-stage { padding: 1rem; border: 1px solid var(--muted); border-radius: 8px; background: var(--panel); }
label, .stage-text { display: flex; flex-direction: column; gap: .25rem; }
input { padding: .45rem; color: var(--ink); background: var(--panel); border: 1px solid var(--muted); border-radius: 4px; }
input[type=number] { width: 4rem; }
button { cursor: pointer; padding: .45rem .7rem; color: var(--ink); background: var(--panel); border: 1px solid var(--muted); border-radius: 4px; }
button:disabled { cursor: default; opacity: .55; }
ol { padding: 0; list-style: none; }
li { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: .6rem; padding: .8rem; border-bottom: 1px solid var(--muted); }
small { color: var(--muted); }
.error { color: #c34b40; }
</style>
