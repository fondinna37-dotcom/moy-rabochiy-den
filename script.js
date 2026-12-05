(() => {
  'use strict';

  // Calendar days stay in local time; noon avoids transitions near midnight.
  function calendarDay(date) {
    return new Date(date.getFullYear(), date.getMonth(), date.getDate(), 12);
  }

  function addDays(date, count) {
    const result = calendarDay(date);
    result.setDate(result.getDate() + count);
    return result;
  }

  function startOfWeek(date) {
    return addDays(date, -((date.getDay() + 6) % 7));
  }

  function dateKey(date) {
    return [String(date.getFullYear()).padStart(4, '0'),
      String(date.getMonth() + 1).padStart(2, '0'),
      String(date.getDate()).padStart(2, '0')].join('-');
  }

  function formatDate(date) {
    return [String(date.getDate()).padStart(2, '0'),
      String(date.getMonth() + 1).padStart(2, '0'),
      String(date.getFullYear()).padStart(4, '0')].join('.');
  }

  const STORAGE_KEY = 'my-workday:mvp:v1';
  const copy = value => JSON.parse(JSON.stringify(value));

  function validDate(value) {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const [year, month, day] = value.split('-').map(Number);
    if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31) return false;
    const parsed = new Date(0);
    parsed.setHours(12, 0, 0, 0);
    parsed.setFullYear(year, month - 1, day);
    return parsed.getFullYear() === year && parsed.getMonth() === month - 1 && parsed.getDate() === day;
  }

  function validData(data) {
    if (!data || Array.isArray(data) || data.schemaVersion !== 1 || !Array.isArray(data.tasks)) return false;
    const ids = new Set();
    for (const task of data.tasks) {
      if (!task || Array.isArray(task) ||
          !['id', 'title', 'client'].every(field => typeof task[field] === 'string' && task[field].trim()) ||
          !validDate(task.date) || !['deadline', 'operational', 'event'].includes(task.type) ||
          typeof task.completed !== 'boolean' || ids.has(task.id)) return false;
      ids.add(task.id);
    }
    return true;
  }

  // Storage is injected so failure tests never touch the user's data.
  function createTaskStore(getStorage, notify = () => {}) {
    let data = null;
    let ready = false;
    let readError = 'read';
    const snapshot = () => ({ ready, data: data === null ? null : copy(data) });
    const fail = kind => {
      notify({ ok: false, kind });
      return { ok: false, kind };
    };
    return {
      snapshot,
      load() {
        ready = false;
        let storage;
        try { storage = getStorage(); }
        catch (error) { readError = 'unavailable'; return fail(readError); }
        let raw;
        try { raw = storage.getItem(STORAGE_KEY); }
        catch (error) {
          readError = error.name === 'SecurityError' ? 'unavailable' : 'read';
          return fail(readError);
        }
        let candidate;
        try {
          candidate = raw === null ? { schemaVersion: 1, tasks: [] } : JSON.parse(raw);
          if (!validData(candidate)) throw new Error('Invalid stored data');
        } catch (error) { readError = 'invalid'; return fail(readError); }
        data = candidate;
        ready = true;
        notify({ ok: true, kind: 'loaded', count: data.tasks.length });
        return { ok: true };
      },
      save(tasks) {
        if (!ready) return fail(readError);
        let candidate;
        let serialized;
        try {
          candidate = { schemaVersion: 1, tasks };
          if (!validData(candidate)) throw new Error('Invalid task data');
          serialized = JSON.stringify(candidate);
          candidate = JSON.parse(serialized);
          if (!validData(candidate)) throw new Error('Invalid serialized data');
        } catch (error) { return fail('invalid-change'); }
        try { getStorage().setItem(STORAGE_KEY, serialized); }
        catch (error) { return fail('write'); }
        data = candidate;
        notify({ ok: true, kind: 'saved', count: data.tasks.length });
        return { ok: true };
      }
    };
  }

  function createTaskAdder(store, makeId = () => globalThis.crypto?.randomUUID?.() || Date.now().toString(36) + '-' + Math.random().toString(36).slice(2)) {
    return input => {
      const state = store.snapshot();
      if (!state.ready) return { ok: false, kind: 'blocked' };
      const title = typeof input.title === 'string' ? input.title.trim() : '';
      const client = typeof input.client === 'string' ? input.client.trim() : '';
      const errors = {};
      if (!title) errors.title = 'Введите название задачи.';
      if (!client) errors.client = 'Укажите клиента или организацию.';
      if (!validDate(input.date)) errors.date = 'Выберите корректную дату выполнения.';
      if (!['deadline', 'operational', 'event'].includes(input.type)) errors.type = 'Выберите вид задачи.';
      if (Object.keys(errors).length) return { ok: false, kind: 'fields', errors };
      const ids = new Set(state.data.tasks.map(task => task.id));
      const base = makeId();
      let id = base;
      let suffix = 1;
      while (ids.has(id)) id = base + '-' + suffix++;
      const task = { id, title, client, date: input.date, type: input.type, completed: false };
      const result = store.save([...state.data.tasks, task]);
      return result.ok ? { ok: true, task } : result;
    };
  }

  function createCompletionSetter(store) {
    return (id, completed) => {
      const state = store.snapshot();
      if (!state.ready) return { ok: false, kind: 'blocked' };
      if (typeof completed !== 'boolean') return { ok: false, kind: 'invalid-change' };
      const task = state.data.tasks.find(task => task.id === id);
      if (!task) return { ok: false, kind: 'not-found' };
      if (task.completed === completed) return { ok: true };
      return store.save(state.data.tasks.map(task => task.id === id ? { ...task, completed } : task));
    };
  }

  function createTaskUpdater(store) {
    return (id, changes) => {
      const state = store.snapshot();
      if (!state.ready) return { ok: false, kind: 'blocked' };
      const original = state.data.tasks.find(task => task.id === id);
      if (!original) return { ok: false, kind: 'not-found' };
      const task = { ...original };
      for (const field of ['title', 'client', 'date', 'type']) {
        if (Object.hasOwn(changes, field)) {
          task[field] = ['title', 'client'].includes(field) && typeof changes[field] === 'string' ? changes[field].trim() : changes[field];
        }
      }
      const errors = {};
      if (typeof task.title !== 'string' || !task.title.trim()) errors.title = 'Введите название задачи.';
      if (typeof task.client !== 'string' || !task.client.trim()) errors.client = 'Укажите клиента или организацию.';
      if (!validDate(task.date)) errors.date = 'Выберите корректную дату выполнения.';
      if (!['deadline', 'operational', 'event'].includes(task.type)) errors.type = 'Выберите вид задачи.';
      if (Object.keys(errors).length) return { ok: false, kind: 'fields', errors };
      const result = store.save(state.data.tasks.map(entry => entry.id === id ? task : entry));
      return result.ok ? { ok: true, task, previousDate: original.date } : result;
    };
  }

  function createTaskRemover(store) {
    return (id, confirmed = false) => {
      if (confirmed !== true) return { ok: false, kind: 'cancelled' };
      const state = store.snapshot();
      if (!state.ready) return { ok: false, kind: 'blocked' };
      if (!state.data.tasks.some(task => task.id === id)) return { ok: false, kind: 'not-found' };
      return store.save(state.data.tasks.filter(task => task.id !== id));
    };
  }

  const russianNames = new Intl.Collator('ru', { sensitivity: 'accent' });

  function groupWeekTasks(tasks, selectedDate) {
    const monday = startOfWeek(selectedDate);
    const from = dateKey(monday);
    const to = dateKey(addDays(monday, 6));
    const visible = tasks.filter(task => task.date >= from && task.date <= to);
    visible.sort((a, b) => {
      if (a.date !== b.date) return a.date < b.date ? -1 : 1;
      const byName = russianNames.compare(a.title, b.title);
      if (byName) return byName;
      return a.id === b.id ? 0 : a.id < b.id ? -1 : 1;
    });
    const result = { pending: [], completed: [] };
    for (const task of visible) {
      const section = result[task.completed ? 'completed' : 'pending'];
      let group = section.at(-1);
      if (!group || group.date !== task.date) {
        group = { date: task.date, tasks: [] };
        section.push(group);
      }
      group.tasks.push(task);
    }
    return result;
  }

  function buildTaskView(tasks, mode, selectedDate) {
    if (mode === 'week') return groupWeekTasks(tasks, selectedDate);
    const compare = (a, b, reverseDates = false) => {
      if (a.date !== b.date) return (a.date < b.date ? -1 : 1) * (reverseDates ? -1 : 1);
      return russianNames.compare(a.title, b.title) || (a.id === b.id ? 0 : a.id < b.id ? -1 : 1);
    };
    const result = { pending: [], completed: [] };
    if (mode === 'all') {
      for (const [section, completed] of [['pending', false], ['completed', true]]) {
        const records = tasks.filter(task => task.completed === completed).sort((a, b) => compare(a, b, completed));
        if (records.length) result[section].push({ tasks: records });
      }
      return result;
    }
    const clientKey = client => client.trim().toLocaleLowerCase('ru');
    const labels = new Map();
    for (const task of tasks) {
      const key = clientKey(task.client);
      if (!labels.has(key)) labels.set(key, task.client.trim());
    }
    const monday = startOfWeek(selectedDate);
    const from = dateKey(monday);
    const to = dateKey(addDays(monday, 6));
    for (const [section, completed] of [['pending', false], ['completed', true]]) {
      const clients = new Map();
      for (const task of tasks) {
        if (task.completed !== completed || task.date < from || task.date > to) continue;
        const key = clientKey(task.client);
        if (!clients.has(key)) clients.set(key, { key, label: labels.get(key), tasks: [] });
        clients.get(key).tasks.push(task);
      }
      result[section] = [...clients.values()].sort((a, b) => russianNames.compare(a.label, b.label) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
      result[section].forEach(group => group.tasks.sort(compare));
    }
    return result;
  }

  // CommonJS is used only by the external tests, not required by the page.
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { addDays, startOfWeek, dateKey, formatDate, STORAGE_KEY, validData, createTaskStore, createTaskAdder, groupWeekTasks, createCompletionSetter, createTaskUpdater, createTaskRemover, buildTaskView };
  }
  if (typeof document === 'undefined') return;

  let selectedWeek = startOfWeek(new Date());
  let selectedMode = 'week';
  const firstDay = document.getElementById('week-start');
  const lastDay = document.getElementById('week-end');

  function renderWeek() {
    const sunday = addDays(selectedWeek, 6);
    firstDay.dateTime = dateKey(selectedWeek);
    firstDay.textContent = formatDate(selectedWeek);
    lastDay.dateTime = dateKey(sunday);
    lastDay.textContent = formatDate(sunday);
    // Calendar-day comparison is only for the label; DST does not change the distance.
    const calendarIndex = date => {
      const utc = new Date(0);
      utc.setUTCFullYear(date.getFullYear(), date.getMonth(), date.getDate());
      return utc.getTime();
    };
    const offset = Math.round((calendarIndex(selectedWeek) - calendarIndex(startOfWeek(new Date()))) / 604800000);
    let label;
    if (offset === 0) label = 'Текущая неделя';
    else if (offset === -1) label = 'Предыдущая неделя';
    else if (offset === 1) label = 'Следующая неделя';
    else {
      const count = Math.abs(offset);
      const plural = new Intl.PluralRules('ru').select(count);
      const word = { one: 'неделю', few: 'недели', many: 'недель' }[plural];
      label = offset < 0 ? 'Неделя ' + count + ' ' + word + ' назад' : 'Неделя через ' + count + ' ' + word;
    }
    document.getElementById('week-label').textContent = label;
    renderTasks();
  }

  document.getElementById('previous-week').addEventListener('click', () => {
    selectedWeek = addDays(selectedWeek, -7);
    renderWeek();
  });
  document.getElementById('next-week').addEventListener('click', () => {
    selectedWeek = addDays(selectedWeek, 7);
    renderWeek();
  });
  document.getElementById('current-week').addEventListener('click', () => {
    selectedWeek = startOfWeek(new Date());
    renderWeek();
  });
  const storageNotice = document.getElementById('storage-notice');
  const taskSections = document.getElementById('task-sections');
  const planner = document.querySelector('main');
  const addButton = document.getElementById('add-task');
  const dialog = document.getElementById('task-dialog');
  const form = document.getElementById('task-form');
  const formNotice = document.getElementById('form-notice');
  const actionNotice = document.getElementById('action-notice');
  const submitButton = document.getElementById('submit-task');
  const fields = Object.fromEntries(['title', 'client', 'date', 'type'].map(name => [name, document.getElementById('task-' + name)]));
  document.querySelectorAll('.view-switcher [data-view]').forEach(button => {
    button.addEventListener('click', () => {
      selectedMode = button.dataset.view;
      actionNotice.hidden = true;
      renderWeek();
    });
  });

  function renderTasks() {
    const state = taskStore.snapshot();
    taskSections.hidden = !state.ready;
    addButton.disabled = !state.ready;
    planner.dataset.view = selectedMode;
    document.getElementById('week-panel').hidden = selectedMode === 'all';
    document.querySelectorAll('.view-switcher [data-view]').forEach(button => button.setAttribute('aria-pressed', String(button.dataset.view === selectedMode)));
    document.getElementById('pending-empty').textContent = selectedMode === 'all' ? 'Нет невыполненных задач.' : 'На выбранную неделю нет невыполненных задач.';
    document.getElementById('completed-empty').textContent = selectedMode === 'all' ? 'Пока нет выполненных задач.' : 'На выбранной неделе пока нет выполненных задач.';
    const lists = [document.getElementById('pending-tasks'), document.getElementById('completed-tasks')];
    lists.forEach(list => list.replaceChildren());
    if (!state.ready) return;
    const types = { deadline: 'По сроку', operational: 'Операционная', event: 'Событийная' };
    const groups = buildTaskView(state.data.tasks, selectedMode, selectedWeek);
    const weekdays = new Intl.DateTimeFormat('ru-RU', { weekday: 'long' });
    [groups.pending, groups.completed].forEach((section, index) => {
      for (const group of section) {
        let targetList = lists[index];
        if (selectedMode !== 'all') {
          const block = document.createElement('li');
          const heading = document.createElement('h3');
          if (selectedMode === 'week') {
            block.className = 'day-group';
            block.dataset.date = group.date;
            const date = new Date(0);
            date.setHours(12, 0, 0, 0);
            const [year, month, dayOfMonth] = group.date.split('-').map(Number);
            date.setFullYear(year, month - 1, dayOfMonth);
            const weekday = weekdays.format(date);
            const headingTime = document.createElement('time');
            headingTime.dateTime = group.date;
            headingTime.textContent = weekday.charAt(0).toUpperCase() + weekday.slice(1) + ', ' + formatDate(date);
            heading.append(headingTime);
          } else {
            block.className = 'client-group';
            block.dataset.client = group.key;
            heading.textContent = group.label;
          }
          targetList = document.createElement('ul');
          targetList.className = 'day-tasks';
          block.append(heading, targetList);
          lists[index].append(block);
        }
        for (const task of group.tasks) {
          const item = document.createElement('li');
          item.dataset.taskId = task.id;
          item.classList.toggle('is-completed', task.completed);
          const label = document.createElement('label');
          label.className = 'task-title';
          const checkbox = document.createElement('input');
          checkbox.type = 'checkbox';
          checkbox.className = 'completion-checkbox';
          checkbox.id = 'completion-' + task.id;
          checkbox.checked = task.completed;
          checkbox.addEventListener('change', () => {
            actionNotice.hidden = true;
            const result = setCompleted(task.id, checkbox.checked);
            if (!result.ok) {
              checkbox.checked = task.completed;
              renderTasks();
            }
            document.getElementById(checkbox.id)?.focus();
          });
          const title = document.createElement('strong');
          title.textContent = task.title;
          label.append(checkbox, title);
          const client = document.createElement('p');
          client.textContent = task.client;
          const meta = document.createElement('p');
          meta.className = 'task-meta';
          const time = document.createElement('time');
          time.dateTime = task.date;
          time.textContent = task.date.split('-').reverse().join('.');
          meta.append(time, ' · ' + types[task.type]);
          item.append(label, client, meta);
          const actions = document.createElement('div');
          actions.className = 'task-actions';
          for (const [action, text, open] of [['edit', 'Редактировать', openEdit], ['move', 'Перенести', openMove], ['delete', 'Удалить', openDelete]]) {
            const button = document.createElement('button');
            button.type = 'button';
            button.id = action + '-' + task.id;
            button.textContent = text;
            button.addEventListener('click', () => open(task.id));
            actions.append(button);
          }
          item.append(actions);
          targetList.append(item);
        }
      }
    });
    document.getElementById('pending-empty').hidden = lists[0].children.length > 0;
    document.getElementById('completed-empty').hidden = lists[1].children.length > 0;
  }

  function renderStorageStatus(result) {
    if (result.ok) {
      planner.dataset.storageState = 'ready';
      renderTasks();
      storageNotice.hidden = true;
      storageNotice.setAttribute('role', 'status');
      storageNotice.textContent = '';
      return;
    }
    planner.dataset.storageState = result.kind === 'write' || result.kind === 'invalid-change' ? 'ready' : 'blocked';
    if (planner.dataset.storageState === 'blocked') {
      taskSections.hidden = true;
      addButton.disabled = true;
    }
    storageNotice.hidden = false;
    storageNotice.setAttribute('role', 'alert');
    if (result.kind === 'unavailable') {
      storageNotice.textContent = 'Хранилище браузера недоступно. Изменения не сохранены. Проверьте, разрешено ли этому приложению сохранять данные в настройках браузера. Откройте приложение в том же обычном, не приватном профиле, где работали ранее. Не очищайте данные сайта. После устранения причины повторно откройте страницу; если ошибка остаётся, обратитесь за технической помощью.';
    } else if (result.kind === 'write') {
      storageNotice.textContent = 'Изменение сохранить не удалось. Последняя сохранённая версия не изменена. Проверьте разрешение на сохранение данных в настройках браузера. Используйте тот же обычный, не приватный профиль. Не очищайте данные сайта. После устранения причины повторите действие; если ошибка остаётся, обратитесь за технической помощью. Значения открытой формы доступны только до её закрытия; перезагрузка их потеряет.';
    } else if (result.kind === 'invalid-change') {
      storageNotice.textContent = 'Изменение не сохранено: данные задачи некорректны. Последняя сохранённая версия не изменена. Проверьте введённые поля и повторите действие. Если ошибка остаётся, обратитесь за технической помощью. Значения открытой формы доступны только до её закрытия; перезагрузка их потеряет.';
    } else {
      storageNotice.textContent = 'Не удалось прочитать данные. Приложение не изменяло сохранённые данные. Убедитесь, что открыли приложение прежним способом и в том же браузере. Не очищайте данные сайта. После устранения причины повторно откройте страницу. Если ошибка повторяется, обратитесь за технической помощью и сообщите текст ошибки. Причина: ' + (result.kind === 'invalid' ? 'повреждённые данные или неподдерживаемая версия формата.' : 'ошибка чтения хранилища.');
    }
  }
  const taskStore = createTaskStore(() => window.localStorage, renderStorageStatus);
  const addTask = createTaskAdder(taskStore);
  const setCompleted = createCompletionSetter(taskStore);
  const updateTask = createTaskUpdater(taskStore);
  const removeTask = createTaskRemover(taskStore);
  let editingId = null;
  let returnFocusId = 'add-task';
  let submitting = false;
  function clearFormErrors() {
    for (const [name, field] of Object.entries(fields)) {
      field.removeAttribute('aria-invalid');
      document.getElementById(name + '-error').hidden = true;
    }
    formNotice.hidden = true;
    formNotice.textContent = '';
  }
  addButton.addEventListener('click', () => {
    if (!taskStore.snapshot().ready) return;
    editingId = null;
    returnFocusId = 'add-task';
    document.getElementById('task-dialog-heading').textContent = 'Новая задача';
    submitButton.textContent = 'Добавить';
    form.reset();
    clearFormErrors();
    fields.date.value = dateKey(new Date());
    fields.type.value = 'deadline';
    actionNotice.hidden = true;
    dialog.showModal();
    fields.title.focus();
  });
  function openEdit(id) {
    const state = taskStore.snapshot();
    const task = state.ready && state.data.tasks.find(task => task.id === id);
    if (!task) return;
    editingId = id;
    returnFocusId = 'edit-' + id;
    form.reset();
    clearFormErrors();
    document.getElementById('task-dialog-heading').textContent = 'Редактирование задачи';
    submitButton.textContent = 'Сохранить';
    for (const [name, field] of Object.entries(fields)) field.value = task[name];
    actionNotice.hidden = true;
    dialog.showModal();
    fields.title.focus();
  }
  function closeTaskDialog() {
    dialog.close();
    form.reset();
    clearFormErrors();
    editingId = null;
    (document.getElementById(returnFocusId) || addButton).focus();
  }
  document.getElementById('cancel-task').addEventListener('click', closeTaskDialog);
  dialog.addEventListener('cancel', event => {
    event.preventDefault();
    closeTaskDialog();
  });
  function trapDialogFocus(event) {
    if (event.key !== 'Tab') return;
    const controls = [...event.currentTarget.querySelectorAll('input, select, button')].filter(control => !control.disabled);
    const first = controls[0];
    const last = controls.at(-1);
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault(); last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault(); first.focus();
    }
  }
  dialog.addEventListener('keydown', trapDialogFocus);
  function showSavedTask(result, mode) {
    const outside = selectedMode !== 'all' && (result.task.date < dateKey(selectedWeek) || result.task.date > dateKey(addDays(selectedWeek, 6)));
    const date = result.task.date.split('-').reverse().join('.');
    const moved = mode === 'move' || (mode === 'edit' && result.previousDate !== result.task.date);
    actionNotice.textContent = mode === 'create'
      ? 'Задача добавлена на ' + date + (outside ? ', за пределы выбранной недели.' : '.')
      : moved ? 'Задача перенесена на ' + date + (outside ? ', за пределы выбранной недели.' : '.') : 'Изменения задачи сохранены.';
    actionNotice.dataset.outsideWeek = String(outside);
    actionNotice.dataset.date = result.task.date;
    actionNotice.dataset.action = moved ? 'moved' : mode;
    actionNotice.hidden = false;
  }
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (!dialog.open || submitting) return;
    submitting = true;
    submitButton.disabled = true;
    clearFormErrors();
    try {
      const mode = editingId === null ? 'create' : 'edit';
      const input = Object.fromEntries(Object.entries(fields).map(([name, field]) => [name, field.value]));
      const result = editingId === null ? addTask(input) : updateTask(editingId, input);
      if (!result.ok) {
        if (result.kind === 'fields') {
          for (const [name, message] of Object.entries(result.errors)) {
            fields[name].setAttribute('aria-invalid', 'true');
            const error = document.getElementById(name + '-error');
            error.textContent = message;
            error.hidden = false;
          }
          fields[Object.keys(result.errors)[0]].focus();
        } else {
          formNotice.textContent = result.kind === 'not-found' ? 'Изменения не сохранены: задача недоступна. Закройте окно и повторно откройте страницу.' : storageNotice.textContent;
          formNotice.hidden = false;
        }
        return;
      }
      closeTaskDialog();
      showSavedTask(result, mode);
    } finally {
      submitting = false;
      submitButton.disabled = false;
    }
  });
  const moveDialog = document.getElementById('move-dialog');
  const moveForm = document.getElementById('move-form');
  const moveDate = document.getElementById('move-date');
  const moveError = document.getElementById('move-date-error');
  const moveNotice = document.getElementById('move-notice');
  const moveSubmit = document.getElementById('submit-move');
  let movingId = null;
  let moving = false;
  function resetMoveErrors() {
    moveDate.removeAttribute('aria-invalid');
    moveError.hidden = true;
    moveNotice.hidden = true;
    moveNotice.textContent = '';
  }
  function openMove(id) {
    const state = taskStore.snapshot();
    const task = state.ready && state.data.tasks.find(task => task.id === id);
    if (!task) return;
    movingId = id;
    resetMoveErrors();
    document.getElementById('move-task-title').textContent = task.title;
    const current = document.getElementById('move-current-date');
    current.dateTime = task.date;
    current.textContent = task.date.split('-').reverse().join('.');
    moveDate.value = task.date;
    actionNotice.hidden = true;
    moveDialog.showModal();
    moveDate.focus();
  }
  function closeMoveDialog() {
    const opener = document.getElementById('move-' + movingId) || addButton;
    moveDialog.close();
    moveForm.reset();
    resetMoveErrors();
    movingId = null;
    opener.focus();
  }
  document.getElementById('cancel-move').addEventListener('click', closeMoveDialog);
  moveDialog.addEventListener('cancel', event => { event.preventDefault(); closeMoveDialog(); });
  moveDialog.addEventListener('keydown', trapDialogFocus);
  moveForm.addEventListener('submit', event => {
    event.preventDefault();
    if (!moveDialog.open || moving) return;
    moving = true;
    moveSubmit.disabled = true;
    resetMoveErrors();
    try {
      const result = updateTask(movingId, { date: moveDate.value });
      if (!result.ok) {
        if (result.kind === 'fields' && result.errors.date) {
          moveDate.setAttribute('aria-invalid', 'true');
          moveError.textContent = result.errors.date;
          moveError.hidden = false;
          moveDate.focus();
        } else {
          moveNotice.textContent = result.kind === 'not-found' ? 'Перенос не сохранён: задача недоступна. Закройте окно и повторно откройте страницу.' : storageNotice.textContent;
          moveNotice.hidden = false;
        }
        return;
      }
      closeMoveDialog();
      showSavedTask(result, 'move');
    } finally {
      moving = false;
      moveSubmit.disabled = false;
    }
  });
  const deleteDialog = document.getElementById('delete-dialog');
  const deleteForm = document.getElementById('delete-form');
  const deleteNotice = document.getElementById('delete-notice');
  const deleteSubmit = document.getElementById('confirm-delete');
  const deleteCancel = document.getElementById('cancel-delete');
  let deletingId = null;
  let deleting = false;
  function openDelete(id) {
    const state = taskStore.snapshot();
    const task = state.ready && state.data.tasks.find(task => task.id === id);
    if (!task) return;
    deletingId = id;
    document.getElementById('delete-task-title').textContent = task.title;
    deleteNotice.hidden = true;
    deleteNotice.textContent = '';
    actionNotice.hidden = true;
    deleteDialog.showModal();
    deleteCancel.focus();
  }
  function closeDeleteDialog() {
    const opener = document.getElementById('delete-' + deletingId) || addButton;
    deleteDialog.close();
    deleteNotice.hidden = true;
    deleteNotice.textContent = '';
    deletingId = null;
    opener.focus();
  }
  deleteCancel.addEventListener('click', closeDeleteDialog);
  deleteDialog.addEventListener('cancel', event => { event.preventDefault(); closeDeleteDialog(); });
  deleteDialog.addEventListener('keydown', trapDialogFocus);
  deleteForm.addEventListener('submit', event => {
    event.preventDefault();
    if (!deleteDialog.open || deleting) return;
    deleting = true;
    deleteSubmit.disabled = true;
    deleteNotice.hidden = true;
    try {
      const result = removeTask(deletingId, true);
      if (!result.ok) {
        deleteNotice.textContent = result.kind === 'not-found' ? 'Удаление не выполнено: задача недоступна. Закройте окно и повторно откройте страницу.' : storageNotice.textContent;
        deleteNotice.hidden = false;
        return;
      }
      closeDeleteDialog();
      actionNotice.textContent = 'Задача удалена.';
      actionNotice.dataset.action = 'deleted';
      delete actionNotice.dataset.date;
      delete actionNotice.dataset.outsideWeek;
      actionNotice.hidden = false;
    } finally {
      deleting = false;
      deleteSubmit.disabled = false;
    }
  });
  taskStore.load();
  renderWeek();
  // Available only when a test fixture explicitly supplies CommonJS.
  if (typeof module !== 'undefined' && module.exports) module.exports.appStore = taskStore;
})();
