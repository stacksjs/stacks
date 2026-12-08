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
  local buddy_marker=""

  if [[ $1 = "make:"* && -n "$BUDDY_OPEN_ON_MAKE_EDITOR" ]]; then
    buddy_marker=$(mktemp "${TMPDIR:-/tmp}/buddy-make.XXXXXX" 2>/dev/null)
  fi

  "$buddy_bin" "$@"

  local buddy_exit_status=$? # Store the exit status so we can return it later

  if [[ -n "$buddy_marker" ]]; then
    if [[ "$buddy_exit_status" -eq 0 ]]; then
      local -a editor_cmd
      editor_cmd=(${(z)BUDDY_OPEN_ON_MAKE_EDITOR})
      local -a created_files
      created_files=(${(f)"$(find "$buddy_dir/app" "$buddy_dir/tests" -type f -newer "$buddy_marker" 2>/dev/null)"})
      if (( ${#editor_cmd[@]} > 0 )); then
        # One call per file, with the path right after the editor's own arguments,
        # as `find -exec editor {} \;` did: a wrapper script or an opener that
        # reads only "$1" still gets every file. No "--" in front: these paths
        # always start with "." or "/", and an opener that takes only paths
        # would treat "--" as a file to open.
        local created_file
        for created_file in "${created_files[@]}"; do
          "${editor_cmd[@]}" "$created_file" 2>/dev/null
        done
      fi
    fi
    rm -f -- "$buddy_marker"
  fi

  return "$buddy_exit_status"
}

bud() {
  buddy "$@"
}

stacks() {
  buddy "$@"
}

# Only define `stx` as a buddy shorthand if no real `stx` CLI binary is installed on PATH.
if ! whence -p stx >/dev/null 2>&1; then
  stx() {
    buddy "$@"
  }
fi

b() {
  buddy "$@"
}

bi() {
  buddy install "$@"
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
  buddy test "$@"
}

bu() {
  buddy upgrade "$@"
}

brb() {
  bun run build "$@"
}

if (( $+functions[compdef] )); then
  compdef _buddy_add_completion buddy bud stacks b
fi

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
  if [[ -n "$(_buddy_find)" ]]; then
    local -a cmds
    cmds=(${(f)"$(_buddy_get_command_list)"})
    compadd -a cmds
  fi
}

_buddy_get_command_list() {
  local bin="$(_buddy_find)"
  [[ -n "$bin" ]] || return 0
  "$bin" list 2>/dev/null \
    | sed -E $'s/\x1B\\[[0-9;]*[[:alpha:]]//g' \
    | awk '/^[[:space:]]+[a-z][a-z0-9:_-]+([[:space:]]|$)/ { print $1 }' \
    | sort -u
}
