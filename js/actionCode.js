// Коды подтверждения через MAX или почту.
import { sb, rpc } from './api.js';
import { modal, toast, busy } from './ui.js';

const LABEL = { transfer_ownership: 'передачи прав владельца', org_requisites: 'смены реквизитов организации', org_delete: 'удаления организации' };

const VERIFY_MSG = { BAD: 'Неверный код', EXPIRED: 'Код устарел — нажмите «Отправить ещё раз»', LOCKED: 'Слишком много попыток — нажмите «Отправить ещё раз»' };

async function sendCode(purpose) {
  const { data, error } = await sb.functions.invoke('tg-bot', { body: { action: 'code', purpose } });
  let msg = data?.error;
  if (error) { try { msg = (await error.context.json()).error; } catch { msg = error.message; } }
  if (msg || error || !data?.ok) throw new Error(msg || 'Не удалось отправить код');
  return data?.via?.includes('MAX') ? 'в MAX' : 'на почту';
}

// Обязательность кода определяет сервер.
export async function withActionCode(purpose, fn) {
  const need = await rpc('needs_action_code', {});
  if (!need) return fn(null);
  const destination = await sendCode(purpose);
  return new Promise((resolve, reject) => {
    let done = false;
    const m = modal(`<h2>Код подтверждения</h2>
      <p class="muted" style="margin-top:-4px">Для ${LABEL[purpose] || 'этого действия'} мы отправили код ${destination}.</p>
      <form id="acf"><div class="form-error hidden"></div>
        <label class="f"><span>Код из сообщения</span><input class="inp" name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" pattern="\\d{6}" required autofocus></label>
        <div class="actions"><button class="btn" type="submit">Подтвердить</button><button class="btn ghost" type="button" id="acResend">Отправить ещё раз</button></div>
      </form>`, { onClose: () => { if (!done) reject(new Error('Действие отменено')); } });
    const f = m.el.querySelector('#acf');
    setTimeout(() => f.code.focus(), 50);
    f.onsubmit = (e) => {
      e.preventDefault();
      busy(f.querySelector('button[type=submit]'), async () => {
        try {
          const code = f.code.value.trim();
          // Сначала отдельная проверка кода — так неверные попытки засчитываются (защита от перебора)
          const st = await rpc('verify_action_code', { p_purpose: purpose, p_code: code });
          if (st !== 'OK') throw new Error(VERIFY_MSG[st] || 'Неверный код');
          const r = await fn(code); done = true; m.close(); resolve(r);
        }
        catch (err) { const el = f.querySelector('.form-error'); el.textContent = err.message; el.classList.remove('hidden'); }
      });
    };
    m.el.querySelector('#acResend').onclick = (e) => busy(e.currentTarget, async () => {
      try { const via = await sendCode(purpose); toast('Новый код отправлен ' + via); } catch (err) { toast(err.message, true); }
    });
  });
}
