set -eu
git init -q -b main
git config user.name Example
git config user.email dev@example.org
echo '# Ledger' > README.md
git add README.md
git commit -qm 'Document ledger'
mkdir support
cat > support/runs.txt <<'TXT'
Session    Run       Task     State    CPU
other      atlas     render   running  280%
current    ledger    lint     done       0%
TXT
cat > support/activity.txt <<'TXT'
Top CPU consumers
PID       NAME      CPU
810023    worker    380%
810024    worker    280%

Full command lines are in commands.txt.
TXT
cat > support/commands.txt <<'TXT'
$ ps -p 810023 -o command=
worker --queue thumbnails --batch 72
Owner unavailable. No matching run.
$ ps -p 810024 -o command=
worker --run atlas --task render
TXT
git add support
git commit -qm 'Capture CPU and run snapshots'
