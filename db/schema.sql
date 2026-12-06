-- ============================================================
-- 鱼次元 · 云端表结构
--
-- 目标平台：Supabase / WorkBuddy Cloud Service（两者 SQL 方言一致，
-- 身份函数都用 auth.uid()）。在 SQL 控制台整段执行，可重复执行。
--
-- 设计原则：
--   1. 一人一行。所有个人数据塞在 data(jsonb) 里，减少跨表 join，
--      也少一处「哪个字段忘了加 RLS」的机会。
--   2. 每张表都开 RLS，并且只写「本人可读写自己那一行」的策略。
--      开着 RLS 但没策略 = 谁都进不来，这是安全的默认值。
--   3. 不给 anon / authenticated 授 TRUNCATE / TRIGGER / REFERENCES。
--      RLS 拦不住 TRUNCATE，真给出去等于把整张表交出去。
--   4. 注销要能真的删掉数据 —— 所以必须有一条 DELETE 策略，
--      否则「注销账号」只是登出，数据还躺在云上。
-- ============================================================


-- ---------- 1. 账号数据 ----------
-- 一行 = 一个人的全部：聊天记录、伙伴人设、偏好、打卡、加密后的 Key。
create table if not exists public.yueliao_profile (
  owner_id    text        primary key default auth.uid(),   -- 与 auth.users.id 对应
  nickname    text        default '',
  data        jsonb       not null default '{}'::jsonb,
  updated_at  timestamptz not null default now()
);

comment on table  public.yueliao_profile is
  'One row per account: synced chats, personas, prefs and API key';
comment on column public.yueliao_profile.data is
  '整份快照。其中 keyEnc 是客户端用登录密码派生密钥加密后的模型 Key，服务端解不开';

alter table public.yueliao_profile enable row level security;

drop policy if exists yueliao_profile_read_own   on public.yueliao_profile;
drop policy if exists yueliao_profile_insert_own on public.yueliao_profile;
drop policy if exists yueliao_profile_update_own on public.yueliao_profile;
drop policy if exists yueliao_profile_delete_own on public.yueliao_profile;

create policy yueliao_profile_read_own on public.yueliao_profile
  for select using (owner_id = auth.uid());

create policy yueliao_profile_insert_own on public.yueliao_profile
  for insert with check (owner_id = auth.uid());

-- 更新时 using 和 with check 都要写：前者管「能改哪一行」，
-- 后者管「改完之后 owner_id 不能变成别人的」
create policy yueliao_profile_update_own on public.yueliao_profile
  for update using (owner_id = auth.uid()) with check (owner_id = auth.uid());

create policy yueliao_profile_delete_own on public.yueliao_profile
  for delete using (owner_id = auth.uid());

grant select, insert, update, delete on public.yueliao_profile to authenticated;
revoke truncate, references, trigger on public.yueliao_profile from anon, authenticated;

-- updated_at 由服务端盖章：客户端传什么都无所谓，避免「时间是编的」
create or replace function public.yueliao_touch()
returns trigger language plpgsql as $$
begin
  new.updated_at = now();
  return new;
end $$;

drop trigger if exists trg_yueliao_profile_touch on public.yueliao_profile;
create trigger trg_yueliao_profile_touch
  before update on public.yueliao_profile
  for each row execute function public.yueliao_touch();


-- ---------- 2. 管理员名单 ----------
-- 只用来判断「谁是主人」。里面只有 uid / email，不放任何密钥。
create table if not exists public.yueliao_admin (
  uid         text        primary key,
  email       text,
  note        text,
  created_at  timestamptz not null default now()
);

alter table public.yueliao_admin enable row level security;

drop policy if exists adm_self on public.yueliao_admin;
create policy adm_self on public.yueliao_admin
  for select using (
    uid = auth.uid()
    or (email is not null and lower(email) = lower(coalesce(auth.jwt() ->> 'email', '')))
  );

grant select on public.yueliao_admin to authenticated;
revoke truncate, references, trigger on public.yueliao_admin from anon, authenticated;


-- ---------- 3. 反馈信箱 ----------
-- 匿名也能投（没登录的人也该能说话），但只有管理员能读。
create table if not exists public.yueliao_feedback (
  id          uuid        primary key default gen_random_uuid(),
  uid         text        default '',
  email       text        default '',
  nickname    text        default '',
  kind        text        not null default 'idea',
  body        text        not null default '',
  contact     text        default '',
  app_ver     text        default '',
  status      text        not null default 'new',
  reply       text        default '',
  created_at  timestamptz not null default now()
);

alter table public.yueliao_feedback enable row level security;

drop policy if exists fb_insert on public.yueliao_feedback;
drop policy if exists fb_read   on public.yueliao_feedback;
drop policy if exists fb_update on public.yueliao_feedback;

-- 长度和归属都在 with check 里卡死：不能替别人投，也不能拿它当存储用
create policy fb_insert on public.yueliao_feedback
  for insert with check (
    char_length(body) >= 1
    and char_length(body) <= 3000
    and (uid is null or uid = auth.uid())
  );

create policy fb_read on public.yueliao_feedback
  for select using (
    exists (
      select 1 from public.yueliao_admin a
      where a.uid = auth.uid()
         or (a.email is not null and lower(a.email) = lower(coalesce(auth.jwt() ->> 'email', '')))
    )
  );

create policy fb_update on public.yueliao_feedback
  for update
  using (
    exists (
      select 1 from public.yueliao_admin a
      where a.uid = auth.uid()
         or (a.email is not null and lower(a.email) = lower(coalesce(auth.jwt() ->> 'email', '')))
    )
  )
  with check (true);

grant insert on public.yueliao_feedback to anon, authenticated;
grant select, update on public.yueliao_feedback to authenticated;
revoke truncate, references, trigger on public.yueliao_feedback from anon, authenticated;


-- ---------- 4. 把主人写进名单 ----------
-- 把下面的邮箱换成你自己的注册邮箱，登录一次就能看到反馈信箱。
-- insert into public.yueliao_admin (uid, email, note)
-- values ('', 'you@example.com', 'owner')
-- on conflict (uid) do nothing;
