// 録音開始前の確認（--restrictedへの対応とログイン状態）に通る偽のclaude。要約の呼び出しでは何もしない。
// ログインの確認は本番と同じく--restricted付きで呼ばれたときだけ、ログイン済みと答える。
export const READY_CLAUDE_SCRIPT = `#!/bin/sh
case "$*" in
  --help) echo "  --restricted";;
  "--restricted auth status --json") echo '{"loggedIn":true}';;
esac
exit 0
`;
