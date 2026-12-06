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
--   5. 服务端不存明文。data 这一列装的是客户端信封加密后的密文，
--      昵称、聊天、头像、打卡、模型 Key 全在里面，服务端没有密钥。
--      运维能看到的只有：账号 id、上次更新时间、一坨字节。
-- ============================================================


-- ---------- 1. 账号数据 ----------
-- 一行 = 一个人的全部：聊天记录、伙伴人设、偏好、打卡、加密后的 Key。
create table if not exists public.yueliao_profile (
  owner_id    text        primary key default auth.uid(),   -- 与 auth.users.id 对应
  -- 已废弃：昵称移进密文了。留着这列只为兼容旧行，客户端不再写入。
  nickname    text        default '',
  -- 信封加密后的快照，形如 {"v":2,"alg":"A256GCM","iv":"...","ct":"..."}
  data        jsonb       not null default '{}'::jsonb,
  -- PBKDF2 参数，换设备时用来从密码重新派生 KEK
  kdf_salt    text,
  kdf_iter    integer     default 210000,
  -- 被 KEK 包裹的 DEK（AES-GCM 密文）。服务端没有密码，解不开
  dek_wrapped text,
  updated_at  timestamptz not null default now()
);

comment on table  public.yueliao_profile is
  'One row per account. All personal content is client-side envelope-encrypted';
comment on column public.yueliao_profile.data is
  '信封加密密文（AES-256-GCM）。服务端无密钥，无法解密';
comment on column public.yueliao_profile.dek_wrapped is
  '被 KEK（PBKDF2(用户密码)）包裹的数据密钥，服务端无法解开';
comment on column public.yueliao_profile.kdf_salt is
  'PBKDF2 盐（非机密，用于换设备重新派生密钥）';
comment on column public.yueliao_profile.nickname is
  '已废弃：昵称移入密文，此列不再写入';

-- 老库升级：已经建过表的话，补上后加的三列（可重复执行）
alter table public.yueliao_profile add column if not exists kdf_salt    text;
alter table public.yueliao_profile add column if not exists kdf_iter    integer default 210000;
alter table public.yueliao_profile add column if not exists dek_wrapped text;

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
