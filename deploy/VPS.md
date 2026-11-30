# Running on a VPS, securely

The bot must be running to answer Telegram, so it lives on a small always-on
server (any provider's ~1 GB / 1 vCPU plan is plenty: Hetzner, DigitalOcean,
Vultr, Linode, OVH, Contabo, roughly $4-6/month). Ubuntu 24.04 LTS assumed.

**Security model in one sentence:** the server accepts no inbound connections
except SSH by key, runs the agent as an unprivileged user (support) in a systemd sandbox,
and talks to Telegram, Google and Anthropic only by making outbound HTTPS calls.

---

## 1. First login, lock the door

```bash
# from your own computer: create a key if you don't have one
ssh-keygen -t ed25519 -C "triage-vps"
# add the PUBLIC key (~/.ssh/id_ed25519.pub) in the provider's dashboard when
# creating the server, then:
ssh root@YOUR_SERVER_IP
```

On the server:

```bash
apt update && apt -y upgrade
apt -y install ufw fail2ban unattended-upgrades

# automatic security patches
dpkg-reconfigure -plow unattended-upgrades

# an admin user for you, so root login can be switched off
adduser admin && usermod -aG sudo admin
rsync --archive --chown=admin:admin ~/.ssh /home/admin
```

**Before closing this session**, open a second terminal and confirm
`ssh admin@YOUR_SERVER_IP` works. Then:

```bash
# SSH: keys only, no root, no passwords
sudo sed -i 's/^#\?PermitRootLogin.*/PermitRootLogin no/'            /etc/ssh/sshd_config
sudo sed -i 's/^#\?PasswordAuthentication.*/PasswordAuthentication no/' /etc/ssh/sshd_config
sudo systemctl restart ssh

# firewall: deny everything incoming except SSH
sudo ufw default deny incoming
sudo ufw default allow outgoing
sudo ufw allow OpenSSH
sudo ufw enable
```

No web port is opened, the bot uses long polling, so it needs none.

## 2. Install the agent as an unprivileged user (support)

```bash
# Node.js LTS
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt -y install nodejs git

# a system user that cannot log in
sudo useradd --system --home /opt/support-agent --shell /usr/sbin/nologin support
sudo mkdir -p /opt/support-agent && sudo chown support:support /opt/support-agent

# copy the project (from your computer):  rsync -av --exclude node_modules \
#   --exclude .env --exclude logs --exclude state ./ admin@IP:/tmp/support-agent/
sudo rsync -a /tmp/support-agent/ /opt/support-agent/
cd /opt/support-agent
sudo -u support npm ci --omit=dev
sudo -u support mkdir -p state logs secrets
```

## 3. Secrets

```bash
sudo -u support nano /opt/support-agent/.env       # paste values; never commit
sudo chmod 600 /opt/support-agent/.env
sudo chmod 700 /opt/support-agent/secrets /opt/support-agent/state
```

Put the Workspace service-account JSON in `secrets/` with `chmod 600`.
Generate the button-signing secret **on the server**:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

## 4. Start the services

```bash
sudo cp deploy/support-agent-bot.service deploy/support-agent-run.service deploy/support-agent-run.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now support-agent-bot
sudo systemctl enable --now support-agent-run.timer

sudo systemctl status support-agent-bot          # should say: active (running)
journalctl -u support-agent-bot -f               # live log
```

The unit files sandbox the process: read-only filesystem except `state/` and
`logs/`, no privilege escalation, no access to `/home`, no capabilities.

## 5. Verify from your phone

1. Send `/whoami` → your id and role.
2. Send `/status` → state and today's counts.
3. Send `/pause`, then `/status` → PAUSED.
4. Owner: `/resume` → tap the confirm button within 60s.

Ask the second person to send `/whoami` too. If they get **no reply**, their id
is not in `TELEGRAM_OPERATOR_IDS`. Silence is the correct response to strangers.

## 6. If something goes wrong

| Situation | Do this |
|---|---|
| Anything looks wrong | `/pause` from Telegram. Instant. |
| Phone lost or stolen | BotFather → `/revoke` the token; change `TELEGRAM_CALLBACK_SECRET` (kills every old button); remove that person's id; `sudo systemctl restart support-agent-bot` |
| Bot token leaked | Same as above. Without the signing secret and an allowlisted id, a leaked token alone cannot approve or resume anything. |
| Need it off completely | Server: `FORCE_HUMAN_REVIEW=true` in `.env`, restart. Telegram cannot undo this. |
| Who did what? | `state/audit.jsonl` records every command, button and refused attempt. |

## 7. Adding a person later

Get their numeric id (they message the bot; `node scripts/telegram-chat-id.mjs`
lists it), append it to `TELEGRAM_OPERATOR_IDS`, restart the bot. Operators can
do everything except `/resume`. There is exactly one owner, by design.
