#!/usr/bin/env zsh
#--------------------------------------------------------------------------
# Stacks buddy plugin for zsh
#--------------------------------------------------------------------------
#
# This plugin adds an `buddy` shell command that will find and execute
# Stacks's buddy command from anywhere within the project. It also
# adds shell completions that work anywhere buddy can be located.
#
# Many thanks to Jess Archer for providing the initial scripts:
# https://github.com/jessarcher/zsh-artisan

buddy() {
  local buddy_path=$(_buddy_find)

  if [[ "$buddy_path" = "" ]]; then
    echo >&2 "shell: buddy not found. Are you in a Stacks directory? This only happens if you are not within a Stacks project, and buddy is not installed globally."
    return 1
  fi

  local buddy_bin="$buddy_path"
  local buddy_dir="$(dirname "$buddy_bin")"
  local buddy_start_time=$(date +%s)

  "$buddy_bin" "$@"

  local buddy_exit_status=$? # Store the exit status so we can return it later

  if [[ $1 = "make:"* && "$BUDDY_OPEN_ON_MAKE_EDITOR" != "" ]]; then
    # Find and open files created by buddy
    find \
    "$buddy_dir/app" \
    "$buddy_dir/tests" \
    -type f \
    -newermt "-$(($(date +%s) - $buddy_start_time + 1)) seconds" \
    -exec "$BUDDY_OPEN_ON_MAKE_EDITOR" {} \; 2>/dev/null
  fi

  return "$buddy_exit_status"
}

bud() {
  buddy "$@"
}

stacks() {
  buddy "$@"
}

stx() {
  buddy "$@"
}

b() {
  buddy "$@"
}

bi() {
  buddy install
}

ba() {
  buddy add "$@"
}

bd() {
  buddy dev "$@"
}

bb() {
  buddy build "$@"
}

bt() {
  buddy test
}

bu() {
  buddy upgrade
}

brb() {
  bun run build
}

compdef _buddy_add_completion buddy

_buddy_find() {
  # First, look for a project-local buddy launcher up the file tree until root
  local dir=.
  until [[ "$dir" -ef / ]]; do
    if [[ -x "$dir/buddy" ]]; then
      echo "$dir/buddy"
      return 0
    fi

    dir+=/..
  done

  # Otherwise, look for a globally installed buddy binary (skipping this zsh function)
  local global_buddy_path=$(whence -p buddy 2>/dev/null)
  if [[ -n "$global_buddy_path" ]]; then
    echo "$global_buddy_path"
    return 0
  fi

  return 1
}

_buddy_add_completion() {
  if [[ "$(_buddy_find)" != "" ]]; then
    compadd $(_buddy_get_command_list)
  fi
}

_buddy_get_command_list() {
  buddy list | sed "s/[[ :space: ]].*//g"
}
