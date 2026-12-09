'use client';
import { useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { api } from '../../lib/api';
import { BackIcon } from '../../components/Icons';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const BUILDING_RE = /^[1-9][0-9]{0,3}$/; // 동: 1~9999
const UNIT_RE = /^[1-9][0-9]{0,4}$/;     // 호수: 1~99999

export default function SignupPage() {
  const router = useRouter();
  const [form, setForm] = useState({ name: '', building: '', unit: '', email: '', password: '', confirm: '' });
  const [errors, setErrors] = useState({});
  const [formError, setFormError] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(e) {
    e.preventDefault();
    const errs = {};
    if (!form.name.trim()) errs.name = '이름을 입력하세요.';
    // 동·호수는 필수: 비어 있으면 가입할 수 없음
    if (!form.building) errs.building = '동을 입력하세요 (필수).';
    else if (!BUILDING_RE.test(form.building)) errs.building = '동은 1~9999 사이 숫자입니다 (예: 101).';
    if (!form.unit) errs.unit = '호수를 입력하세요 (필수).';
    else if (!UNIT_RE.test(form.unit)) errs.unit = '호수는 1~99999 사이 숫자입니다 (예: 1203).';
    if (!EMAIL_RE.test(form.email)) errs.email = '이메일 형식이 올바르지 않습니다.';
    if (form.password.length < 8) errs.password = '비밀번호는 8자 이상이어야 합니다.';
    if (form.password !== form.confirm) errs.confirm = '비밀번호가 일치하지 않습니다.';
    setErrors(errs);
    setFormError('');
    if (Object.keys(errs).length) return;

    setBusy(true);
    try {
      await api('/auth/signup', {
        method: 'POST',
        body: { name: form.name, building: form.building, unit: form.unit, email: form.email, password: form.password },
        auth: false,
      });
      alert('가입이 완료되었습니다. 로그인하세요.');
      router.replace('/login');
    } catch (err) {
      if (err.status === 409) setErrors({ email: '이미 가입된 이메일입니다.' });
      else if (err.details) setErrors(Object.fromEntries(err.details.map((d) => [d.field, d.message])));
      else setFormError(err.message);
    } finally {
      setBusy(false);
    }
  }

  const set = (k) => (e) => setForm({ ...form, [k]: e.target.value });
  // 동·호수는 숫자만 (앞의 0 은 빼고)
  const setNo = (k) => (e) => setForm({ ...form, [k]: e.target.value.replace(/\D/g, '').replace(/^0+/, '').slice(0, k === 'building' ? 4 : 5) });
  const noField = (key, label, suffix, placeholder) => (
    <div>
      <label htmlFor={key}>{label} <span className="req" aria-hidden="true">*</span></label>
      <div className="input-unit">
        <input id={key} inputMode="numeric" placeholder={placeholder} value={form[key]} onChange={setNo(key)}
          required aria-required="true" aria-invalid={errors[key] ? 'true' : 'false'}
          className={errors[key] ? 'invalid' : ''} />
        <span>{suffix}</span>
      </div>
      {errors[key] && <div className="field-error">{errors[key]}</div>}
    </div>
  );
  const field = (key, label, type, placeholder, auto) => (
    <>
      <label htmlFor={key}>{label}</label>
      <input id={key} type={type} placeholder={placeholder} value={form[key]} onChange={set(key)}
        autoComplete={auto} className={errors[key] ? 'invalid' : ''} />
      {errors[key] && <div className="field-error">{errors[key]}</div>}
    </>
  );

  return (
    <main className="auth-wrap">
      <form className="auth-card" onSubmit={submit} noValidate>
        <div className="titlebar">
          <Link href="/login" className="icon-btn" aria-label="로그인으로 돌아가기"><BackIcon /></Link>
          <h1 style={{ margin: 0, fontSize: 17 }}>회원가입</h1>
          <span />
        </div>
        <p className="hint" style={{ textAlign: 'center' }}>계정을 만들고 우리 세대(동·호수)의 가전 기기를 연결합니다</p>
        {field('name', '이름', 'text', '이름', 'name')}
        <div className="two-col">
          {noField('building', '동', '동', '101')}
          {noField('unit', '호수', '호', '1203')}
        </div>
        <p className="hint" style={{ marginTop: 6 }}><span className="req">*</span> 동·호수는 필수입니다. 같은 동·호수로 가입한 가족은 기기를 함께 보고 제어합니다</p>
        {field('email', '이메일', 'email', 'user@example.com', 'email')}
        {field('password', '비밀번호', 'password', '********', 'new-password')}
        {field('confirm', '비밀번호 확인', 'password', '********', 'new-password')}
        {formError && <div className="form-error">{formError}</div>}
        <div className="stack">
          <button className="primary" type="submit" disabled={busy}>{busy ? '처리 중…' : '가입하기'}</button>
          <Link href="/login" className="text-link">로그인으로 돌아가기</Link>
        </div>
      </form>
    </main>
  );
}
