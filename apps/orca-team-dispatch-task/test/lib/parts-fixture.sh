#!/usr/bin/env bash
# 既存の Orca スタブに、部分の Run と worktree の応答を足す。
nested_orca() {
  local key
  export ORCA_STUB_PART_REPO="${R:-}"
  for key in orchestration_run-create orchestration_run-show orchestration_run-use orchestration_run-current \
      orchestration_inbox orchestration_check orchestration_worker-show worktree_create worktree_list worktree_rm; do
    rm -f "$ORCA_STUB_DIR/$key.rc"
    ln -sf "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/parts-fixture.sh" "$ORCA_STUB_DIR/$key.hook"
  done
}
mail() {
  local sequence
  touch "$ORCA_STUB_DIR/inbox.jsonl"
  sequence=$(($(wc -l < "$ORCA_STUB_DIR/inbox.jsonl") + 1))
  jq -cn --arg id "$1" --arg type "$2" --arg from "$3" --arg to "$4" --arg subject "$5" \
    --argjson payload "${6:-null}" --arg thread "${7:-}" --arg body "${8:-}" --argjson sequence "$sequence" \
    '{id:$id,type:$type,from_handle:$from,to_handle:$to,subject:$subject,body:$body,payload:$payload,thread_id:$thread,sequence:$sequence,read:0}' \
    >> "$ORCA_STUB_DIR/inbox.jsonl"
}
split_task() {
  local dir=$1 role=$2 repo=${3:-/tmp}
  mkdir -p "$dir/roles/$role"
  [[ -f "$dir/workers.json" ]] || echo '{}' > "$dir/workers.json"
  jq --arg role "$role" '.split="on" | .integration_role=$role | .roles[$role].terminal="term_w" |
    .roles[$role].dispatch |= (if . == null or . == "" then "ctx_x" else . end) | .roles[$role].agent //= "codex"' \
    "$dir/workers.json" > "$dir/workers.tmp"
  mv "$dir/workers.tmp" "$dir/workers.json"
  [[ -f "$dir/run.json" ]] || jq -cn --arg repo "$repo" \
    '{run_id:"run_x",parent_handle:"term_p",repo_root:$repo,integration_branch:"main"}' > "$dir/run.json"
  echo '{"run_id":"run_n","parent_handle":"term_w"}' > "$dir/parts.json"
}
split_without_mark() {
  jq 'del(.split)' "$1/workers.json" > "$1/workers.tmp"
  mv "$1/workers.tmp" "$1/workers.json"
}
divided_task() {
  local dir=$1 review=${2:-on} phase=${3:-on}
  split_task "$dir" design
  jq --arg review "$review" --arg phase "$phase" '
    .weight="divide" | .phase_b="off" | .review_mode=$review | .design_mode="plan" |
    .part_config={review_mode:$review,phase_b:$phase,setup:"skip",roles:(
      {design:{agent:"claude"}} +
      (if $review=="on" then {design_review:{agent:"codex"}} else {} end) +
      (if $phase=="on" then {exec:{agent:"codex"}} else {} end) +
      (if $review=="on" and $phase=="on" then {exec_review:{agent:"claude"}} else {} end)
    )}' "$dir/workers.json" > "$dir/workers.tmp"
  mv "$dir/workers.tmp" "$dir/workers.json"
  echo 'Division' > "$dir/division.md"
  echo '{"approved_at":1,"at_once":4,"parts":["api","ui","db"],"added":{}}' > "$dir/division.json"
}
full_part() {
  local parent=$1 slug=$2 state=$3 trees=${4:-} dir="$1/.dispatch/$2"
  local role repo task dispatch terminal branch wt outcome status roles
  mkdir -p "$dir"
  repo=$(jq -r '.repo_root' "$parent/run.json")
  [[ -f "$parent/parts.json" ]] || echo '{"run_id":"run_n","parent_handle":"term_w"}' > "$parent/parts.json"
  jq -cn --arg repo "$repo" '{run_id:"run_n",parent_handle:"term_w",repo_root:$repo}' > "$dir/run.json"
  jq --arg parent "$parent" '.part_config | {
    part_of:$parent,integration:"merge",cleanup:"end",ask_via:"coordinator",review_mode,phase_b,
    integration_role:(if .phase_b=="on" then "exec" else "design" end),roles:(.roles|map_values(.+{retained:false}))
  }' "$parent/workers.json" > "$dir/workers.json"
  printf 'Request for %s\n' "$slug" > "$dir/request.md"
  : > "$dir/receipts"
  roles=$(jq -r '.roles | keys[]' "$dir/workers.json")
  for role in $roles; do
    mkdir -p "$dir/roles/$role"
    outcome=""
    case "$state:$role" in
      review_only:design_review|design_failed:design_review|planned:design*|waiting_code_review:design*|building:design*|succeeded:*|merged:*) outcome=succeeded;;
      design_failed:design) outcome=failed;;
      waiting_review:design_review|designing:design*|waiting_code_review:exec_review|building:exec*) ;;
      *) continue;;
    esac
    task="task_${slug}_${role}"
    dispatch="ctx_${slug}_${role}"
    terminal="term_${slug}_${role}"
    branch="orca/${slug}-${role}"
    wt=""
    if [[ -n "$trees" ]]; then
      wt="$trees/${slug}-${role}"
      git -C "$repo" worktree add -q -b "$branch" "$wt"
      jq -cn --arg wt "$wt" --arg branch "$branch" --arg key "${slug}_${role}" '{
        id:("r1::"+$wt),path:$wt,branch:("refs/heads/"+$branch),comment:("stamp_"+$key),
        instanceId:("inst_"+$key),identity:{key:("wt2:local:inst_"+$key)}
      }' >> "$ORCA_STUB_DIR/worktrees.jsonl"
    fi
    jq --arg r "$role" --arg t "$task" --arg d "$dispatch" --arg h "$terminal" --arg b "$branch" \
      --arg wt "$wt" --arg key "${slug}_${role}" '
      .roles[$r]+={task:$t,dispatch:$d,terminal:$h,branch:$b} |
      if $wt=="" then . else .roles[$r]+={worktree_id:("r1::"+$wt),worktree_path:$wt,
        worktree_created_by_this_run:true,worktree_terminals:[$h],creates:[{stamp:("stamp_"+$key),answer:("inst_"+$key)}]}
      end' "$dir/workers.json" > "$dir/workers.tmp"
    mv "$dir/workers.tmp" "$dir/workers.json"
    if [[ -n "$outcome" ]]; then
      status=done; [[ "$outcome" != failed ]] || status=error
      printf 'worker_done|%s|%s|%s\n' "$task" "$dispatch" "$outcome" >> "$dir/receipts"
      jq -cn --arg status "$status" '{status:$status}' > "$dir/roles/$role/status.json"
    else
      echo '{"status":"executing"}' > "$dir/roles/$role/status.json"
    fi
  done
  jq -Rn '[inputs]' "$dir/receipts" > "$dir/received.json"
  rm "$dir/receipts"
  case "$state" in
    planned|waiting_code_review|building|succeeded|merged) echo PLAN > "$dir/plan.md";;
  esac
  [[ "$state" != merged ]] || echo '{"merged":true}' > "$dir/integration-result.json"
}
part() {
  local dir="$1/.dispatch/$2" slug=$2 state=$3 wt=${4:-} task="" dispatch="" terminal="" repo
  mkdir -p "$dir/roles/exec"
  repo=$(jq -r '.repo_root // "/tmp"' "$1/run.json")
  jq -cn --arg repo "$repo" '{run_id:"run_n",parent_handle:"term_w",repo_root:$repo}' > "$dir/run.json"
  if [[ "$state" != not_started ]]; then task="task_$slug"; dispatch="ctx_$slug"; terminal="term_$slug"; fi
  jq -cn --arg dir "$1" --arg slug "$slug" --arg task "$task" --arg dispatch "$dispatch" --arg terminal "$terminal" --arg wt "$wt" \
    '{part_of:$dir,integration_role:"exec",integration:"merge",roles:{exec:{task:$task,dispatch:$dispatch,terminal:$terminal,
      branch:("orca/"+$slug),agent:"codex"} }} |
      if $wt == "" then . else .roles.exec += {worktree_id:("r1::"+$wt),worktree_path:$wt,worktree_created_by_this_run:true,
        worktree_terminals:[$terminal],creates:[{stamp:("stamp_"+$slug),answer:("inst_"+$slug)}]} end' > "$dir/workers.json"
  jq -cn --arg state "$state" '{status:$state}' > "$dir/roles/exec/status.json"
  case "$state" in
    succeeded|merged|not_used|failed)
      local outcome=succeeded
      [[ "$state" != failed ]] || outcome=failed
      jq -cn --arg row "worker_done|$task|$dispatch|$outcome" '[$row]' > "$dir/received.json";;
    stopping) echo '{}' > "$dir/roles/exec/stopped.json";;
    stopped) echo '{"confirmed_at":1}' > "$dir/roles/exec/stopped.json";;
  esac
  case "$state" in
    merged) echo '{"merged":true}' > "$dir/integration-result.json";;
    not_used) echo '{"not_used":"out of scope"}' > "$dir/integration-result.json";;
  esac
  if [[ -n "$wt" ]]; then
    jq -cn --arg slug "$slug" --arg wt "$wt" '{id:("r1::"+$wt),path:$wt,branch:("refs/heads/orca/"+$slug),
      comment:("stamp_"+$slug),instanceId:("inst_"+$slug),identity:{key:("wt2:local:inst_"+$slug)}}' >> "$ORCA_STUB_DIR/worktrees.jsonl"
  fi
}

# 分割したタスクのレビュー依頼と、配送済みの判定を記録する。
divided_review() {
  local dir=$1 round=$2 head=${3:-} subject="review-plan: round $2"
  [[ -z "$head" ]] || subject="$subject merged whole $head"
  jq '.roles.design_review={dispatch:"ctx_division_review"}' "$dir/workers.json" > "$dir/w"
  mv "$dir/w" "$dir/workers.json"
  mkdir -p "$dir/review"
  printf 'VERDICT: approved\n' > "$dir/review/plan-round-$round-findings.md"
  [[ -f "$dir/sent.json" ]] || echo '[]' > "$dir/sent.json"
  jq --arg request "$subject" --arg verdict "review-verdict: round $round" '.+[
    {from:"term_w",to:"design_review",subject:$request},{from:"term_review",to:"design",subject:$verdict}
  ]' "$dir/sent.json" > "$dir/sent.tmp"
  mv "$dir/sent.tmp" "$dir/sent.json"
}
if [[ "${BASH_SOURCE[0]}" != "$0" ]]; then return; fi

set -uo pipefail
dir=$ORCA_STUB_DIR
key="${1}_${2}"
shift 2
arg() {
  local prev="" x
  for x in "$@"; do
    if [[ "$prev" == "$wanted" ]]; then printf '%s' "$x"; return; fi
    if [[ "$x" == "$wanted="* ]]; then printf '%s' "${x#*=}"; return; fi
    prev=$x
  done
}
# 結果は標準入力で渡す。Linux は引数 1 つを 128KB までに限るので、大きな受信箱を --argjson で渡すと jq が起動しない
receipt() { jq -c '{ok:true,result:.}' <<<"$1" > "$dir/$key"; }
refuse() {
  jq -cn --arg code "$1" '{ok:false,error:{code:$code}}' > "$dir/$key"
  echo 1 > "$dir/$key.rc"
}
run_result() {
  receipt "$(jq -cn --arg run "$1" --arg handle "$2" --arg objective "${3:-}" \
    '{run:{id:$run,coordinator_handle:$handle,objective:$objective}}')"
}
from=$(wanted=--from arg "$@")
run=$(wanted=--run arg "$@")
terminal=$(wanted=--terminal arg "$@")
if [[ -f "$dir/$key.fail" ]]; then refuse unreadable; exit 0; fi
rm -f "$dir/$key.rc"
case "$key" in
  orchestration_run-create)
    if [[ "$from" == term_p ]]; then run_result run_x term_p
    else
      objective=$(wanted=--objective arg "$@")
      printf '%s' "$from" > "$dir/coordinator_n"
      printf '%s' "$objective" > "$dir/objective_n"
      run_result run_n "$from" "$objective"
    fi;;
  orchestration_run-show)
    id=$(wanted=--id arg "$@")
    if [[ "$id" == run_x ]]; then run_result run_x term_p
    else run_result run_n "$(cat "$dir/coordinator_n" 2>/dev/null || echo term_w)"; fi;;
  orchestration_run-use)
    printf '%s' "$from" > "$dir/coordinator_n"; run_result run_n "$from";;
  orchestration_run-current)
    if [[ -f "$dir/coordinator_n" && "$(cat "$dir/coordinator_n")" == "$from" ]]; then
      run_result run_n "$from" "$(cat "$dir/objective_n" 2>/dev/null || true)"
    else receipt '{"run":null}'; fi;;
  orchestration_inbox|orchestration_check)
    touch "$dir/inbox.jsonl"
    selector=$terminal
    if [[ -n "$run" && "$key" == orchestration_check ]]; then selector="run:$run"; fi
    if [[ "$key" == orchestration_check && -z "$run" ]]; then
      case "$selector" in
        term_w|term_new) selector="run:run_n";;
      esac
    fi
    limit=$(wanted=--limit arg "$@"); limit=${limit:-50}
    if [[ "$key" == orchestration_inbox && -f "$dir/inbox-limit.fail" && "$limit" == "$(cat "$dir/inbox-limit.fail")" ]]; then
      refuse unreadable; exit 0
    fi
    unread=false; [[ "$key" != orchestration_check ]] || unread=true
    jq -cs --arg to "$selector" --argjson unread "$unread" --argjson limit "$limit" \
      'map(select(($to == "" or .to_handle == $to) and ($unread == false or .read == 0))) |
       sort_by(.sequence) | (if $unread then . else reverse end) | .[:$limit]' "$dir/inbox.jsonl" > "$dir/inbox.msgs"
    receipt "$(jq -c --arg run "$run" '{runId:$run,messages:.,count:length}' "$dir/inbox.msgs")"
    if [[ "$unread" == true && " $* " != *" --peek "* && ! -f "$dir/check.repeat" ]]; then
      jq -c --slurpfile msgs "$dir/inbox.msgs" 'if .id as $id | any($msgs[0][]; .id == $id) then .read=1 else . end' \
        "$dir/inbox.jsonl" > "$dir/inbox.tmp"
      mv "$dir/inbox.tmp" "$dir/inbox.jsonl"
    fi;;
  orchestration_worker-show)
    dispatch=$(wanted=--dispatch arg "$@"); state=active; status=dispatched
    if [[ -f "$dir/worker/$dispatch" ]]; then read -r state status < "$dir/worker/$dispatch"; fi
    receipt "$(jq -cn --arg state "$state" --arg status "$status" --arg id "$dispatch" \
      '{dispatch:{id:$id,status:$status,runId:"run_n"},worker:{state:$state,agentTerminalHandle:("term_"+($id|ltrimstr("ctx_")))}}')";;
  worktree_list)
    touch "$dir/worktrees.jsonl"
    receipt "$(jq -cs '{worktrees:.}' "$dir/worktrees.jsonl")";;
  worktree_create)
    if [[ -f "$dir/create.fail" && ! -f "$dir/create.made" ]]; then refuse "$(cat "$dir/create.fail")"; exit; fi
    repo=$(wanted=--repo arg "$@"); repo=${repo#path:}; repo=${repo:-$ORCA_STUB_PART_REPO}
    name=$(wanted=--name arg "$@")
    base=$(wanted=--base-branch arg "$@"); base=${base:-HEAD}
    [[ ! -f "$dir/create.base" ]] || base=$(cat "$dir/create.base")
    stamp=$(wanted=--comment arg "$@")
    instance=$(uuidgen)
    wt="$dir/$name"; branch="orca/$name"
    if [[ -e "$wt" ]] || git -C "$repo" show-ref --verify --quiet "refs/heads/$branch"; then
      wt="$wt-2"; branch="$branch-2"
    fi
    git -C "$repo" worktree add -q -b "$branch" "$wt" "$base" || { refuse git_error; exit; }
    head=$(git -C "$wt" rev-parse HEAD)
    row=$(jq -cn --arg wt "$wt" --arg name "$name" --arg branch "$branch" --arg stamp "$stamp" \
      --arg instance "$instance" --arg head "$head" '{id:("r1::"+$wt),path:$wt,displayName:$name,
      branch:("refs/heads/"+$branch),comment:$stamp,instanceId:$instance,head:$head,
      identity:{key:("wt2:local:"+$instance)}}')
    added=$row
    if [[ -f "$dir/create.swap" ]]; then
      git -C "$wt" checkout -q -b other "$base^"
      if [[ "$(cat "$dir/create.swap")" == orca ]]; then
        added=$(jq -c --arg i "$(uuidgen)" '.instanceId=$i | .identity.key=("wt2:local:"+$i)' <<< "$row")
      fi
    fi
    echo "$added" >> "$dir/worktrees.jsonl"
    if [[ -f "$dir/create.fail" ]]; then refuse "$(cat "$dir/create.fail")"
    else
      setup=""; [[ ! -f "$dir/create.setup" ]] || setup=$(cat "$dir/create.setup")
      receipt "$(jq -cn --argjson wt "$row" --arg state "$setup" '{worktree:$wt,setup:{state:$state}}')"
    fi;;
  worktree_rm)
    if [[ -f "$dir/rm.fail" ]]; then refuse rm_failed; exit; fi
    selector=$(wanted=--worktree arg "$@")
    touch "$dir/worktrees.jsonl"
    row=$(jq -cs --arg s "$selector" 'map(select(("id:"+.id)==$s or ("identity:"+.identity.key)==$s)) | first // empty' "$dir/worktrees.jsonl")
    if [[ -z "$row" ]]; then refuse selector_not_found; exit; fi
    wt=$(jq -r '.path' <<< "$row")
    git -C "$wt" worktree remove --force "$wt" || { refuse git_error; exit; }
    jq -c --argjson row "$row" 'select(.instanceId != $row.instanceId)' "$dir/worktrees.jsonl" > "$dir/worktrees.tmp"
    mv "$dir/worktrees.tmp" "$dir/worktrees.jsonl"; receipt '{}';;
esac
