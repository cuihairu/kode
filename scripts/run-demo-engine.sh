#!/bin/sh
# Mini ARPG demo real-engine acceptance (DEMO-GAME-001..005, 036 dual service groups).
#
# 纪律:不直跑仓库资产——先把 templates/assets 复制到独立运行
# 目录,再对 res/server/kbengine.xml 做数据库/网卡覆盖,引擎从运行目录起服。
#
# 用法:
#   scripts/run-demo-engine.sh start [KBE_ROOT]   # 复制模板→起 9 进程
#   scripts/run-demo-engine.sh bots               # 起无头玩家 bots(已起服后)
#   scripts/run-demo-engine.sh stop               # 杀掉本脚本起的全部引擎进程
#   scripts/run-demo-engine.sh clean              # stop + 删运行目录
#
# Cross-server arena (DEMO-GAME-036): KBE_DEMO_GROUP=2 starts the second group.
#   1) scripts/run-demo-engine.sh start            # group 1 (home) first, creates DB/tables
#   2) scripts/run-demo-engine.sh bots
#   3) KBE_DEMO_GROUP=2 scripts/run-demo-engine.sh start   # group 2 (arena), shared DB, no reset
#   4) KBE_DEMO_GROUP=2 scripts/run-demo-engine.sh bots
#   group 2: uid=UUID=1002; cid remapped into the 9-space (disjoint from group 1);
#   -arena run dir; client ports shifted by +100; no second machine (per-host singleton);
#   no DB reset (shared kode_demo; only group 1 stop+reset clears it).
#
# 环境变量:
#   KBE_ROOT        引擎仓根(默认 ~/workspaces/kbengine;二进制在 kbe/bin/server)
#   KBE_DEMO_ASSETS 资产源目录(默认项目模板 templates/assets；可覆盖为任意完整项目资产根)
#   KBE_DEMO_RUN    run dir (default ~/.cache/kode-demo-engine-run; group 2 adds -arena)
#   KBE_DEMO_DB     MySQL host (default 127.0.0.1:3306, db kode_demo)
#   KBE_DEMO_NIC    engine internalInterface (default: first global LAN address, or set explicitly)
#   KBE_DEMO_DB_RESET  rebuild a clean DB before start (default 1; =0 skips; group 2 always skips)
#   KBE_DEMO_MYSQL_BIN mysql 客户端(默认 mysql)
#   KBE_DEMO_DB_USER  数据库账号(默认 root;本地库用 kbe 时设 kbe)
#   KBE_DEMO_GROUP  service group (default 1=home; 2=cross-server arena)
#   KBE_DEMO_ARENA_DRILL  opt-in 036 arena drill (default 0). The drill
#                   DESTROYS the avatar on level-up (custody transfer),
#                   so only arena acceptance legs set 1 (on the HOME group
#                   start); every other leg keeps its avatars alive.
#
# 验收锚(起服后 grep 运行目录 logs/):
#   "Spaces[?] created"                Spaces 空间管理器建立
#   "Space[?] created (index=1)"       Space 基实体建立
#   "Space cell[?].onGetCell" 或 "space established"  cell 空间就绪
#   "spawn done: [id, id, id]"         刷怪表生成 3 只 Monster
#   "Avatar[?].onEnterSpace"           角色进世界(bots 登录建角后)
#   group 2 anchors: "ArenaMgr[?] created" / "setupArena" / "PICKUP dbid=" / "ENTRANT"
set -eu

REPO_ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
FIXTURE=${KBE_DEMO_ASSETS:-"$REPO_ROOT/templates/assets"}
KBE_ROOT=${KBE_ROOT:-"$HOME/workspaces/kbengine"}
GROUP=${KBE_DEMO_GROUP:-1}
ENGINE_ROOT="$KBE_ROOT/kbe"
[ -d "$KBE_ROOT/bin/server" ] && ENGINE_ROOT="$KBE_ROOT"
ENGINE_RES="$ENGINE_ROOT/res"
ENGINE_BIN="$ENGINE_ROOT/bin/server"
RUN_DIR=${KBE_DEMO_RUN:-"$HOME/.cache/kode-demo-engine-run"}
[ "$GROUP" = "2" ] && RUN_DIR="$RUN_DIR-arena"
DB_HOST_PORT=${KBE_DEMO_DB:-127.0.0.1:3306}
DB_NAME=kode_demo
DB_USER=${KBE_DEMO_DB_USER:-root}
DB_PASS=${KBE_DEMO_DB_PASS:-kbengine_root_pw_2026}

DB_HOST=${DB_HOST_PORT%%:*}
DB_PORT=${DB_HOST_PORT##*:}

# group2 (arena) component-id transform. group1 cids differ per component
# type ONLY in the first digit (1..8) with a uniform "1" in second place;
# swapping the first digit to a bare 9 would collapse every type onto one
# id. Keep the type digit: "9" + <type digit> + tail (drop the uniform
# second char to stay 19 digits) -> every id distinct within group2 and
# disjoint from group1 (which never starts with 9).
cid_arena() {
	c=$1
	printf '9%s%s\n' "${c%"${c#?}"}" "${c#??}"
}

detect_nic() {
	if [ -n "${KBE_DEMO_NIC:-}" ]; then printf '%s\n' "$KBE_DEMO_NIC"; return; fi
	# prefer a 192.168.x global address (LAN engine discovery), fall
	# back to the first global address; no address -> set KBE_DEMO_NIC
	addr=$(ip -4 -o addr show scope global 2>/dev/null | awk '$4 ~ /^192\.168\./ {print $4; exit}' | cut -d/ -f1)
	[ -n "$addr" ] || addr=$(ip -4 -o addr show scope global 2>/dev/null | awk 'NR==1{print $4; exit}' | cut -d/ -f1)
	[ -n "$addr" ] || { echo "run-demo-engine: 未找到可用网卡地址,请设 KBE_DEMO_NIC" >&2; exit 1; }
	printf '%s\n' "$addr"
}

write_kbengine_xml() {
	nic=$1
	# group2 client-port shift: the two groups share the host, so the
	# arena side moves every client-facing port +100 to stay bindable.
	# Empty for group1; injected right after each </internalInterface>
	# (inside the app element, never inside internalInterface itself).
	LOGINAPP_PORTS=""
	BASEAPP_PORTS=""
	CELL_TELNET_PORT=33301
	BASE_TELNET_PORT=33300
	INTERFACES_PORTS=""
	if [ "$GROUP" = "2" ]; then
		LOGINAPP_PORTS='<externalTcpPorts_min> 20113 </externalTcpPorts_min><externalTcpPorts_max> 0 </externalTcpPorts_max><http_cbport> 21113 </http_cbport>'
		BASEAPP_PORTS='<externalTcpPorts_min> 20115 </externalTcpPorts_min><externalTcpPorts_max> 20119 </externalTcpPorts_max><externalUdpPorts_min> 20105 </externalUdpPorts_min><externalUdpPorts_max> 20109 </externalUdpPorts_max>'
		CELL_TELNET_PORT=33401
		BASE_TELNET_PORT=33400
		INTERFACES_PORTS='<port_min> 30198 </port_min><port_max> 30199 </port_max>'
	fi
	cat > "$RUN_DIR/res/server/kbengine.xml" <<EOF
<root>
	<trace_packet><debug_type> 0 </debug_type></trace_packet>
	<publish><state> 0 </state><script_version> 0.1.0 </script_version></publish>
	<dbmgr>
		<InterfacesServiceAddr><enable> false </enable></InterfacesServiceAddr>
		<account_system>
			<account_resetPassword><enable> true </enable></account_resetPassword>
			<account_registration><enable> true </enable><loginAutoCreate> true </loginAutoCreate></account_registration>
		</account_system>
		<databaseInterfaces>
			<default>
				<type> mysql </type>
				<host> $DB_HOST </host>
				<port> $DB_PORT </port>
				<auth><username> $DB_USER </username><password> $DB_PASS </password><encrypt> false </encrypt></auth>
				<databaseName> $DB_NAME </databaseName>
			</default>
		</databaseInterfaces>
		<!-- DEMO-GAME-036: both groups set shareDB so the cross-group
		     entity custody arbitration (kbe_serverlog/kbe_entitylog +
		     serverGroupID) is active; the boot gate refuses a mixed
		     setting, so this face must always stay symmetric. -->
		<shareDB> true </shareDB>
	</dbmgr>
	<machine><internalInterface> $nic </internalInterface></machine>
	<logger><internalInterface> $nic </internalInterface></logger>
	<interfaces><internalInterface> $nic </internalInterface>$INTERFACES_PORTS</interfaces>
	<baseappmgr><internalInterface> $nic </internalInterface></baseappmgr>
	<cellappmgr><internalInterface> $nic </internalInterface></cellappmgr>
	<cellapp><internalInterface> $nic </internalInterface>
		<telnet_service>
			<port> $CELL_TELNET_PORT </port>
			<password> kbe-demo-cell </password>
			<default_layer> python </default_layer>
		</telnet_service>
	</cellapp>
	<loginapp><internalInterface> $nic </internalInterface>$LOGINAPP_PORTS</loginapp>
	<!-- DEMO-GAME-024: the fixed bots --cid only pins the account names
	     together with a non-zero account_name_suffix_inc (engine default
	     0 = random suffix per bots process, so every re-boot logged into
	     NEW accounts and the persisted-avatar replay never ran --
	     2026-12-01 real-machine finding). -->
	<bots><internalInterface> $nic </internalInterface>
		<account_infos>
			<account_name_suffix_inc> 1 </account_name_suffix_inc>
		</account_infos>
	</bots>
	<baseapp><backupPeriod> 500 </backupPeriod><internalInterface> $nic </internalInterface>$BASEAPP_PORTS
		<telnet_service>
			<port> $BASE_TELNET_PORT </port>
			<password> kbe-demo-base </password>
			<default_layer> python </default_layer>
		</telnet_service>
	</baseapp>
</root>
EOF
}

reset_database() {
	# dbmgr 拒绝复用上一次跑过的库(残留表/账号会让 app::initialize 失败,
	# 引擎各端口全部不监听):start 前先重建干净库。本库为本脚手架专用,
	# KBE_DEMO_DB_RESET=0 可跳过(诊断脏库残留时用)。
	if [ "$GROUP" = "2" ]; then
		echo "db reset skipped (group2 shares the home database; reset only from group1)"
		return
	fi
	if [ "${KBE_DEMO_DB_RESET:-1}" != "1" ]; then
		echo "db reset skipped (KBE_DEMO_DB_RESET=0)"
		return
	fi
	MYSQL_BIN=${KBE_DEMO_MYSQL_BIN:-mysql}
	command -v "$MYSQL_BIN" >/dev/null 2>&1 || {
		echo "run-demo-engine: mysql client not found (set KBE_DEMO_MYSQL_BIN)" >&2
		exit 1
	}
	# reset failure must abort the start: a silent fall-through boots the
	# engine on a STALE database (037 live finding: a failed reset still
	# started the stack on the previous run's rows, colliding with any
	# other group still sharing the database).
	if ! MYSQL_PWD="$DB_PASS" "$MYSQL_BIN" -h "$DB_HOST" -P "$DB_PORT" -u "$DB_USER" <<SQL
DROP DATABASE IF EXISTS $DB_NAME;
CREATE DATABASE $DB_NAME;
SQL
	then
		echo "run-demo-engine: database reset FAILED, aborting start (stale DB would poison the run)" >&2
		exit 1
	fi
	echo "database $DB_NAME reset on $DB_HOST:$DB_PORT/$DB_NAME"
}

prepare_run_dir() {
	nic=$(detect_nic)
	rm -rf "$RUN_DIR"
	mkdir -p "$RUN_DIR"
	cp -r "$FIXTURE/." "$RUN_DIR/"
	# 清掉仓库夹具里的 IDE 配置残影,保持运行目录纯净
	rm -rf "$RUN_DIR/.vscode"
	write_kbengine_xml "$nic"
	echo "run dir: $RUN_DIR (group=$GROUP nic=$nic db=$DB_HOST:$DB_PORT/$DB_NAME)"
}

engine_env() {
	cat <<EOF
KBE_ROOT='$KBE_ROOT'
KBE_RES_PATH='$ENGINE_RES/:$RUN_DIR/res/:$RUN_DIR/scripts/:$RUN_DIR/'
KBE_BIN_PATH='$ENGINE_BIN/'
KBE_DEMO_LOG_DIR='$RUN_DIR/logs-proc'
KBE_DEMO_EVIDENCE='$RUN_DIR/evidence.log'
KBE_DEMO_GROUP='$GROUP'
KBE_DEMO_ARENA_DRILL='${KBE_DEMO_ARENA_DRILL:-0}'
EOF
	# group2 engine uid: getUserUID() reads env UUID first (platform.h);
	# UID cannot be used here because bash keeps UID readonly. A distinct
	# uid is what makes the machine register both groups side by side.
	# The hot-reload HTTP ports must also shift (+100): both groups host
	# a baseapp/cellapp pair on this host and the defaults (8090/8091)
	# can only be bound once.
	if [ "$GROUP" = "2" ]; then
		echo "UUID='1002'"
		echo "KODE_HOT_RELOAD_BASE_PORT='8190'"
		echo "KODE_HOT_RELOAD_CELL_PORT='8191'"
		echo "KBE_DEMO_INTERFACES_POLL_PORT='31040'"
	fi
}

do_start() {
	prepare_run_dir
	reset_database
	eval "$(engine_env)"
	export KBE_ROOT KBE_RES_PATH KBE_BIN_PATH KBE_DEMO_LOG_DIR KBE_DEMO_EVIDENCE KBE_DEMO_GROUP
	if [ -d "$ENGINE_ROOT/lib" ]; then
		export LD_LIBRARY_PATH="$ENGINE_ROOT/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
	fi
	export KBE_DEMO_ARENA_DRILL="${KBE_DEMO_ARENA_DRILL:-0}"
	# group2-only env (UUID / hot-reload ports) is emitted by engine_env
	# but export needs the conditional form: an exported-but-empty UUID
	# would parse as uid 0 and poison the engine identity.
	if [ "$GROUP" = "2" ]; then
		export UUID=1002 KODE_HOT_RELOAD_BASE_PORT=8190 KODE_HOT_RELOAD_CELL_PORT=8191 KBE_DEMO_INTERFACES_POLL_PORT=31040
	fi
	mkdir -p "$KBE_DEMO_LOG_DIR"
	cd "$RUN_DIR"
	# log4cxx 的 DailyRollingFileAppender 不会创建父目录:logs/ 必须先于进程存在,
	# 否则脚本层 INFO 日志(空间建立/刷怪/进世界验收锚)整批静默丢失。
	mkdir -p "$RUN_DIR/logs"
	# stdbuf 行缓冲:引擎嵌入的 Python 输出/日志写 stdout 是块缓冲,重定向文件时
	# 进程活着期间看不到任何行;行缓冲后验收锚(Spaces/Space/进世界)实时可见。
	RUN() { stdbuf -oL -eL "$@"; }
	if [ "$GROUP" = "2" ]; then
		# Arena group: no machine (per-host singleton, group1's machine
		# registers both uids), every cid remapped into the 9-space.
		RUN "$KBE_BIN_PATH/logger" --cid=$(cid_arena 1129653375331859700) --gus=2 >"$KBE_DEMO_LOG_DIR/logger.out" 2>&1 &
		RUN "$KBE_BIN_PATH/interfaces" --cid=$(cid_arena 1129652375332859700) --gus=3 >"$KBE_DEMO_LOG_DIR/interfaces.out" 2>&1 &
		RUN "$KBE_BIN_PATH/dbmgr" --cid=$(cid_arena 3129652375332859700) --gus=4 >"$KBE_DEMO_LOG_DIR/dbmgr.out" 2>&1 &
		RUN "$KBE_BIN_PATH/baseappmgr" --cid=$(cid_arena 4129652375332859700) --gus=5 >"$KBE_DEMO_LOG_DIR/baseappmgr.out" 2>&1 &
		RUN "$KBE_BIN_PATH/cellappmgr" --cid=$(cid_arena 5129652375332859700) --gus=6 >"$KBE_DEMO_LOG_DIR/cellappmgr.out" 2>&1 &
		RUN "$KBE_BIN_PATH/baseapp" --cid=$(cid_arena 6129652375332859700) --gus=7 >"$KBE_DEMO_LOG_DIR/baseapp.out" 2>&1 &
		RUN "$KBE_BIN_PATH/cellapp" --cid=$(cid_arena 7129652375332859700) --gus=8 >"$KBE_DEMO_LOG_DIR/cellapp.out" 2>&1 &
		RUN "$KBE_BIN_PATH/loginapp" --cid=$(cid_arena 8129652375332859700) --gus=9 >"$KBE_DEMO_LOG_DIR/loginapp.out" 2>&1 &
		echo "8 processes starting (group2 arena, uid=1002); logs: $KBE_DEMO_LOG_DIR/"
		return
	fi
	RUN "$KBE_BIN_PATH/machine" --cid=2129652375332859700 --gus=1 >"$KBE_DEMO_LOG_DIR/machine.out" 2>&1 &
	# machine owns UDP 20086 (component discovery). All nine processes race
	# for it when launched back-to-back; whichever component binds *:20086
	# first makes machine abort with "Address already in use" and the whole
	# boot loses discovery (BundleBroadcast errors everywhere). Stagger so
	# machine always binds first.
	sleep 1
	RUN "$KBE_BIN_PATH/logger" --cid=1129653375331859700 --gus=2 >"$KBE_DEMO_LOG_DIR/logger.out" 2>&1 &
	RUN "$KBE_BIN_PATH/interfaces" --cid=1129652375332859700 --gus=3 >"$KBE_DEMO_LOG_DIR/interfaces.out" 2>&1 &
	RUN "$KBE_BIN_PATH/dbmgr" --cid=3129652375332859700 --gus=4 >"$KBE_DEMO_LOG_DIR/dbmgr.out" 2>&1 &
	RUN "$KBE_BIN_PATH/baseappmgr" --cid=4129652375332859700 --gus=5 >"$KBE_DEMO_LOG_DIR/baseappmgr.out" 2>&1 &
	RUN "$KBE_BIN_PATH/cellappmgr" --cid=5129652375332859700 --gus=6 >"$KBE_DEMO_LOG_DIR/cellappmgr.out" 2>&1 &
	RUN "$KBE_BIN_PATH/baseapp" --cid=6129652375332859700 --gus=7 >"$KBE_DEMO_LOG_DIR/baseapp.out" 2>&1 &
	RUN "$KBE_BIN_PATH/cellapp" --cid=7129652375332859700 --gus=8 >"$KBE_DEMO_LOG_DIR/cellapp.out" 2>&1 &
	RUN "$KBE_BIN_PATH/loginapp" --cid=8129652375332859700 --gus=9 >"$KBE_DEMO_LOG_DIR/loginapp.out" 2>&1 &
	echo "9 processes starting; logs: $KBE_DEMO_LOG_DIR/, script log: $RUN_DIR/logs/"
}

do_bots() {
	eval "$(engine_env)"
	export KBE_ROOT KBE_RES_PATH KBE_BIN_PATH KBE_DEMO_LOG_DIR KBE_DEMO_EVIDENCE KBE_DEMO_GROUP
	if [ -d "$ENGINE_ROOT/lib" ]; then
		export LD_LIBRARY_PATH="$ENGINE_ROOT/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
	fi
	if [ "$GROUP" = "2" ]; then
		export UUID=1002 KODE_HOT_RELOAD_BASE_PORT=8190 KODE_HOT_RELOAD_CELL_PORT=8191 KBE_DEMO_INTERFACES_POLL_PORT=31040
	fi
	cd "$RUN_DIR"
	# DEMO-GAME-024: fixed --cid pins the bots account names
	# (bot_<cid>_<n>, create_and_login_handler.cpp) so re-boots log into
	# the SAME accounts and the DB round-trip (reqSelectAvatar ->
	# createEntityFromDBID) actually replays persisted avatars.
	bots_cid=8129652375332859701
	[ "$GROUP" = "2" ] && bots_cid=$(cid_arena "$bots_cid")
	stdbuf -oL -eL "$KBE_BIN_PATH/bots" --cid="$bots_cid" >"$KBE_DEMO_LOG_DIR/bots.out" 2>&1 &
	echo "bots started (group=$GROUP headless players; see $RUN_DIR/logs/ for onEnterSpace)"
}

do_stop() {
	# group-scoped kill: match the cid prefix baked into the command
	# lines so stopping one group leaves the other group alive.
	if [ "$GROUP" = "2" ]; then
		pkill -f "cid=9[0-9]2965" 2>/dev/null || true
	else
		pkill -f "cid=[1-8]12965" 2>/dev/null || true
	fi
	echo "engine processes stopped (group=$GROUP)"
}

case "${1:-}" in
	start) do_start ;;
	bots) do_bots ;;
	stop) do_stop ;;
	clean) do_stop; rm -rf "$RUN_DIR"; echo "cleaned $RUN_DIR" ;;
	*) sed -n '2,44p' "$0"; exit 2 ;;
esac
