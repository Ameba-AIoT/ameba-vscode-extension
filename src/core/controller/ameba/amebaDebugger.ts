import { Empty, EmptyRequest } from "@shared/proto/cline/common"
import * as fs from "fs/promises"
import * as os from "os"
import * as path from "path"
import * as vscode from "vscode"
import { HostProvider } from "@/hosts/host-provider"
import { ShowMessageType } from "@/shared/proto/host/window"
import { fileExistsAtPath } from "@/utils/fs"
import type { Controller } from "../index"

interface CommandsConfig {
	preCommands: {
		"set substitute-path": string[][]
		dir: string[]
		"add-symbol-file": string[]
	}
	overrideCommands: string[]
}

interface CoreConfig {
	device: string
	targetName?: string
	breakPoints: number
	watchPoints: number
	isMaster: boolean
	port: number
}

interface ToolchainInfo {
	version: string
	type: "ASDK" | "VSDK"
}

const DEVICES: Record<string, Record<string, CoreConfig>> = {
	amebasmart: {
		CA32: { device: "Cortex-A32", targetName: "ap", breakPoints: 6, watchPoints: 4, isMaster: false, port: 58922 },
		KM4: { device: "Cortex-M33", targetName: "hp", breakPoints: 8, watchPoints: 1, isMaster: true, port: 58920 },
		KM0: { device: "Cortex-M23", targetName: "lp", breakPoints: 2, watchPoints: 1, isMaster: false, port: 58921 },
	},
	amebadplus: {
		KM4: { device: "Cortex-M33", breakPoints: 4, watchPoints: 1, isMaster: true, port: 58920 },
		KM0: { device: "Cortex-M23", breakPoints: 4, watchPoints: 1, isMaster: false, port: 58921 },
	},
	amebalite: {
		KM4: { device: "Cortex-M33", breakPoints: 8, watchPoints: 1, isMaster: true, port: 58920 },
	},
	amebagreen2: {
		KM4TZ: { device: "Cortex-M55", breakPoints: 4, watchPoints: 1, isMaster: true, port: 58920 },
		KM4NS: { device: "Cortex-M55", breakPoints: 4, watchPoints: 1, isMaster: false, port: 58921 },
	},
	amebad: {
		KM4: { device: "Cortex-M33", breakPoints: 8, watchPoints: 4, isMaster: true, port: 58920 },
		KM0: { device: "Cortex-M23", breakPoints: 4, watchPoints: 2, isMaster: false, port: 58921 },
	},
}

// 确保 activeBatchSessions 是全局唯一的
const activeBatchSessions = new Map<string, vscode.DebugSession>()
// 确保 disposables 也是全局唯一的，所有轮次的调试都用这个数组
const disposables: vscode.Disposable[] = []
let isDebugging = false

// 辅助函数：将路径转换为 POSIX 风格 (OpenOCD/GDB 在 Windows 下也更喜欢 /)
function toPosixPath(p: string): string {
	return p.split(path.sep).join("/")
}

/**
 * @param configName
 * @param buildDir
 * @returns config
 */
async function isConfigSet(configName: string, buildDir: string): Promise<boolean> {
	const configFilePath = path.join(buildDir, ".config")
	let configContent = ""
	try {
		configContent = await fs.readFile(configFilePath, "utf-8")
	} catch (error) {
		console.log(`'.config' file not found at ${configFilePath}. Assuming all configs are disabled.`)
	}
	const _isConfigSet = (name: string): boolean => configContent.includes(`${name}=y`)

	return _isConfigSet(configName)
}

async function parseToolchainMinorVersion(scriptPath: string): Promise<string | undefined> {
	if (!(await fileExistsAtPath(scriptPath))) {
		console.warn(`[Ameba Env] ${scriptPath} not found. Cannot check environment.`)
		return undefined
	}

	const content = await fs.readFile(scriptPath, "utf-8")
	const verMatch = content.match(/set\(ToolChainVerMinor (\d+)\)/)
	if (verMatch && verMatch[1]) {
		const toolChainVerMinor = verMatch[1]
		console.log(`ToolChainVerMinor: ${toolChainVerMinor}`)
		return toolChainVerMinor
	} else {
		console.log(`ToolChainVerMinor not found in ${scriptPath}`)
		return undefined
	}
}

async function parseToolchainMajorVersion(scriptPath: string): Promise<ToolchainInfo> {
	const defaultMajorVer = "10.3.1"

	const defaultResult: ToolchainInfo = {
		version: defaultMajorVer,
		type: "ASDK",
	}

	try {
		const cmakeContent = await fs.readFile(scriptPath, "utf-8")
		const match = cmakeContent.match(/set\(\s*v_([AV])SDK_VER\s+([\d.]+)\s*\)/)

		if (match && match[1] && match[2]) {
			const sdkTypeChar = match[1]
			const version = match[2]

			const sdkType = sdkTypeChar === "A" ? "ASDK" : "VSDK"

			console.log(`Found ${sdkType} version in CMakeLists.txt: ${version}`)

			return {
				version: version,
				type: sdkType,
			}
		} else {
			console.log(`v_ASDK_VER or v_VSDK_VER not found in ${scriptPath}, using default: ${defaultMajorVer}`)
			return defaultResult
		}
	} catch (error) {
		console.warn(`Could not read ${scriptPath} to determine SDK version. Using default: ${defaultMajorVer}. Error: ${error}`)
		return defaultResult
	}
}

async function getAmebaToolChainVersion(icSelection: string, sdkRoot: string): Promise<string> {
	const projectDir = path.join(sdkRoot, `${icSelection}_gcc_project`)
	const socDir = path.join(sdkRoot, `component/soc/${icSelection}/project`)
	const cmakeFileDir = (await fileExistsAtPath(socDir)) ? socDir : projectDir
	const cmakeFilePath = path.join(cmakeFileDir, "CMakeLists.txt")
	const toolchainVerMajor: ToolchainInfo = await parseToolchainMajorVersion(cmakeFilePath)

	const cmakePath = path.join(
		sdkRoot,
		"cmake",
		"toolchain",
		`ameba-toolchain-${toolchainVerMajor.type.toLowerCase()}-${toolchainVerMajor.version}.cmake`,
	)
	const toolchainVerMinor = await parseToolchainMinorVersion(cmakePath)
	return `${toolchainVerMajor.type.toLowerCase()}-${toolchainVerMajor.version}-${toolchainVerMinor}`
}

/**
 * @param {string} configName - "Debug amebadplus KM4"
 * @returns isMaster
 */
async function getCoreMasterStatus(configName: string): Promise<boolean> {
	const matchedDeviceKey = Object.keys(DEVICES).find((deviceKey) => configName.toLowerCase().includes(deviceKey.toLowerCase()))

	if (!matchedDeviceKey) {
		console.warn(`Could not find a known device in config name: "${configName}"`)
		return false
	}

	const deviceConfig = DEVICES[matchedDeviceKey]
	const matchedCoreKey = Object.keys(deviceConfig).find((coreKey) => configName.includes(coreKey))

	if (!matchedCoreKey) {
		console.warn(`Could not find a known core for device ${matchedDeviceKey} in: "${configName}"`)
		return false
	}

	const isMaster = deviceConfig[matchedCoreKey].isMaster
	console.log(`[Parsed] Config: "${configName}" -> Device: ${matchedDeviceKey}, Core: ${matchedCoreKey}, isMaster: ${isMaster}`)

	return isMaster
}

/**
 * @param {string} sdkRoot
 * @param {string} icSelection
 * @returns {Promise<{configFile: string, preCommandsFile: string}>}
 */
async function resolveCompatibleConfigs(
	sdkRoot: string,
	icSelection: string,
): Promise<{ configFile: string; preCommandsFile: string; svdFile: string }> {
	const scriptBaseDirOld = path.join(sdkRoot, `${icSelection}_gcc_project/utils/jlink_script`)
	const scriptBaseDirNew = path.join(sdkRoot, `tools/scripts/jlink_script/openocd`)
	const svdDirNew = path.join(sdkRoot, `tools/scripts/jlink_script/svd`)
	const scriptBaseDir = (await fileExistsAtPath(scriptBaseDirNew)) ? scriptBaseDirNew : scriptBaseDirOld
	const svdDir = (await fileExistsAtPath(svdDirNew)) ? svdDirNew : scriptBaseDirOld
	const svdFile = toPosixPath(path.join(svdDir, `${icSelection}_ips_internal.svd`))

	if (scriptBaseDir === scriptBaseDirNew) {
		const configFile = toPosixPath(path.join(scriptBaseDir, `${icSelection}_openocd.cfg`))
		const preCommandsFile = toPosixPath(path.join(scriptBaseDir, `${icSelection}_openocd.json`))
		return { configFile, preCommandsFile, svdFile }
	}

	const configPathNew = toPosixPath(path.join(scriptBaseDir, "openocd.cfg"))
	const configPathOld = toPosixPath(path.join(scriptBaseDir, "ameba.cfg"))

	const jsonPathNew = toPosixPath(path.join(scriptBaseDir, "openocd.json"))
	const jsonPathOld = toPosixPath(path.join(scriptBaseDir, "ameba.json"))

	const [hasNewConfig, hasNewJson] = await Promise.all([fileExistsAtPath(configPathNew), fileExistsAtPath(jsonPathNew)])

	const configFile = hasNewConfig ? configPathNew : configPathOld
	const preCommandsFile = hasNewJson ? jsonPathNew : jsonPathOld

	return { configFile, preCommandsFile, svdFile }
}

async function startRemoteOpenocd(controller: Controller, remoteServer: string, debugConfig: any): Promise<boolean> {
	const sdkRoot = await controller.getAmebaSdkRoot()
	const icSelection = await controller.getAmebaIcSelection()

	if (!sdkRoot) {
		throw new Error("Ameba SDK root directory not configured.")
	}

	if (!icSelection) {
		throw new Error("Ameba IC not selected.")
	}

	const amebaConfig = vscode.workspace.getConfiguration("ameba")
	const adapterType = amebaConfig.get<string>("debug.adapterType") ?? "daplink"
	const adapterSpeed = amebaConfig.get<number>("debug.adapterSpeed") ?? 4000
	const { configFile, preCommandsFile, svdFile } = await resolveCompatibleConfigs(sdkRoot, icSelection)

	if (!(await fileExistsAtPath(configFile))) {
		throw new Error(`${configFile} not found.`)
	}
	const configContent = await fs.readFile(configFile, "utf-8")
	const extConfig: any = {
		device: "openocd",
		cfgfile: configContent,
		adapter: adapterType,
		speed: adapterSpeed,
		preCommands: "",
	}

	const cmds = debugConfig.openOCDPreConfigLaunchCommands as string[]
	const preCommands = cmds.map((cmd: string) => `-c "${cmd}"`).join(" ")
	if (preCommands.length > 0) {
		extConfig.preCommands = preCommands
	}

	const result = await controller.requestOpenOcd("start_openocd", remoteServer, JSON.stringify(extConfig))
	if (!result) {
		throw new Error(`Request for remote start openocd timeout.`)
	}
	return true
}

async function stopRemoteOpenocd(controller: Controller, remoteServer: string): Promise<boolean> {
	const result = await controller.requestOpenOcd("stop_openocd", remoteServer, "")
	if (!result) {
		HostProvider.window.showMessage({
			type: ShowMessageType.ERROR,
			message: `Remote stop openocd failed.`,
		})
		return false
	}
	return true
}

async function getAmebaDebugConfig(
	controller: Controller,
	core: string,
	compound: boolean,
	remoteServer: string | undefined,
): Promise<vscode.DebugConfiguration | undefined> {
	// 1. Get global configs
	const sdkRoot = await controller.getAmebaSdkRoot()
	const icSelection = await controller.getAmebaIcSelection()
	const socSelection = await controller.getAmebaSocSelection()
	const toolchainDir = await controller.getAmebaToolChainEnv()
	const prebuiltsDir = await controller.getAmebaPrebuiltsDir()

	// 2.1 Check if the SDK path is available.
	if (!sdkRoot) {
		throw new Error("Ameba SDK root directory not configured.")
	}
	if (!toolchainDir || !prebuiltsDir) {
		throw new Error("Ameba SDK toolchain/prebuilts not configured.")
	}
	if (!icSelection || !socSelection) {
		throw new Error("Ameba IC not selected.")
	}

	// 2. Toolchain version
	const toolchainVer = await getAmebaToolChainVersion(icSelection, sdkRoot)

	// *** NEW: Get debugger configuration from settings ***
	const envValid = await controller.getAmebaEnvValid(sdkRoot)
	const amebaConfig = vscode.workspace.getConfiguration("ameba")
	const requestType = amebaConfig.get<string>("debug.requestType") ?? "launch"
	const adapterType = amebaConfig.get<string>("debug.adapterType") ?? "daplink"
	const adapterSpeed = amebaConfig.get<number>("debug.adapterSpeed") ?? 4000
	const runToEntryPoint = amebaConfig.get<string>("debug.runToEntryPoint") ?? undefined
	const allStop = amebaConfig.get<boolean>("debug.allStop") ?? true
	const runSync = amebaConfig.get<boolean>("debug.runSync") ?? false
	const liveWatch = amebaConfig.get<boolean>("debug.liveWatch") ?? false
	const liveWatchCore = amebaConfig.get<string>("debug.liveWatchCore") ?? "KM4"
	const liveWatchSamplesPerSecond = amebaConfig.get<number>("debug.liveWatchSamplesPerSecond") ?? 1
	const isWin = process.platform === "win32"

	const gdbExe = isWin ? "mingw32/newlib/bin/arm-none-eabi-gdb.exe" : "linux/newlib/bin/arm-none-eabi-gdb"
	const openocdPath = isWin
		? "xpack-openocd-0.12.0-7-win32-x64/xpack-openocd-0.12.0-7/bin/openocd.exe"
		: "xpack-openocd-0.12.0-7-linux-x64/xpack-openocd-0.12.0-7/bin/openocd"
	let expandedBaseToolchainDir = toolchainDir
	if (!isWin && toolchainDir.startsWith("~")) {
		expandedBaseToolchainDir = path.join(os.homedir(), toolchainDir.substring(1))
		console.log(`Expanded toolchain path from "${toolchainDir}" to "${expandedBaseToolchainDir}"`)
	}
	console.log(`sdkRoot: ${sdkRoot}, ToolchainDir: ${expandedBaseToolchainDir}, toolchainVer: ${toolchainVer}`)

	const coreInfo = DEVICES[icSelection][core]
	if (!coreInfo) {
		throw new Error(`${core} not found.`)
	}
	const targetName = coreInfo.targetName || core.toLocaleLowerCase()
	const isMaster = coreInfo.isMaster
	const gdbPath = toPosixPath(path.join(expandedBaseToolchainDir, toolchainVer, gdbExe))
	const projectDir = toPosixPath(path.join(sdkRoot, `${icSelection}_gcc_project`))
	const buildDir = envValid ? path.join(sdkRoot, `build_${socSelection}`, "build") : path.join(projectDir, "build")
	// Resolve compatible executable file
	const executableDir = envValid
		? path.join(buildDir, `project_${targetName}`)
		: path.join(projectDir, `project_${targetName}/asdk`)
	const executable = toPosixPath(path.join(executableDir, `image/target_img2.axf`))
	const { configFile, preCommandsFile, svdFile } = await resolveCompatibleConfigs(sdkRoot, icSelection)
	const serverpath = toPosixPath(path.join(prebuiltsDir, openocdPath))
	let serverType = "openocd"

	// 1. 如果指定了远程服务器 IP，强制 external
	if (remoteServer) {
		serverType = "external"
	}
	// 2. 如果是多核模式下的从核（Slave），强制 external 去连主核
	else if (compound && !isMaster) {
		serverType = "external"
	}
	const host = remoteServer || "localhost"
	const port = coreInfo.port

	console.log(`serverType: ${serverType}`)
	console.log(`compound: ${compound} isMaster: ${isMaster}`)

	if (!(await fileExistsAtPath(gdbPath))) {
		throw new Error(`${gdbPath} not found.`)
	}

	if (!(await fileExistsAtPath(executable))) {
		throw new Error(`${executable} not found.`)
	}

	if (!(await fileExistsAtPath(configFile))) {
		throw new Error(`${configFile} not found.`)
	}

	if (serverType === "openocd" && !(await fileExistsAtPath(serverpath))) {
		throw new Error(`${serverpath} not found.`)
	}

	const basicConfig: any = {
		name: `Debug ${socSelection} ${core}`,
		type: "ride-debug",
		request: requestType,
		cwd: sdkRoot,
		gdbPath: gdbPath,
		executable: executable,
		svdFile: "",
		rtosAware: {
			enabled: true,
			initial: "off",
		},
		allStop: allStop,
		runSync: runSync,
		servertype: serverType,
		serverpath: serverpath,
		device: coreInfo.device,
		configFiles: [],
		debuggerArgs: [
			"-iex",
			"maintenance set target-async on",
			"-iex",
			"set pagination off",
			"-iex",
			"set confirm off",
			"-iex",
			"set verbose off",
			"-iex",
			"set complaints 0",
			"-iex",
			"set exec-done-display off",
			"-iex",
			"set trace-commands off",
			"-iex",
			"set print address on",
			"-iex",
			"set trust-readonly-sections on",
			"-iex",
			"set step-mode on",
		],
		openOCDPreConfigLaunchCommands: [],
		preLaunchCommands: [],
		overrideLaunchCommands: [],
		preAttachCommands: [],
		overrideAttachCommands: [],
		hardwareBreakpoints: { limit: coreInfo.breakPoints, require: true },
		hardwareWatchpoints: { limit: coreInfo.watchPoints, require: true },
		showDevDebugOutput: "raw",
		internalConsoleOptions: "openOnSessionStart",
	}

	const liveWatchConfig: any = {
		enabled: liveWatch,
		samplesPerSecond: liveWatchSamplesPerSecond,
	}

	if (liveWatchCore.toUpperCase() === core && liveWatch) {
		basicConfig.liveWatch = liveWatchConfig
	}

	if (await fileExistsAtPath(svdFile)) {
		basicConfig.svdFile = svdFile
	}

	let preCommands: any = []
	let overrideCommands: any = []
	if (requestType === "launch") {
		preCommands = basicConfig.preLaunchCommands
		overrideCommands = basicConfig.overrideLaunchCommands
	} else if (requestType === "attach") {
		preCommands = basicConfig.preAttachCommands
		overrideCommands = basicConfig.overrideAttachCommands
	}
	if (!(await fileExistsAtPath(preCommandsFile))) {
		overrideCommands.push("mem 0xa5a5a5a4 0xa5a5a5a6 none")
		overrideCommands.push("mem 0xffffff00 0xffffffff none")
		overrideCommands.push("set mem inaccessible-by-default off")
	} else {
		const fileContent = await fs.readFile(preCommandsFile, "utf-8")
		const commandsConfig = JSON.parse(fileContent)
		const coreConfig: CommandsConfig | undefined = commandsConfig[core]
		if (!coreConfig) {
			overrideCommands.push("mem 0xa5a5a5a4 0xa5a5a5a6 none")
			overrideCommands.push("mem 0xffffff00 0xffffffff none")
			overrideCommands.push("set mem inaccessible-by-default off")
		} else {
			for (const command of coreConfig.preCommands["set substitute-path"]) {
				if (command.length !== 2) {
					continue
				}
				const preRomBuildPath = command[0]
				const resolvedCommand = command[1].replace("${socSelection}", socSelection)
				const localPath = toPosixPath(`${sdkRoot}/${resolvedCommand}`)
				if (!(await fileExistsAtPath(localPath))) {
					console.warn(`[Ameba SDK] File path not found at: ${localPath}`)
					continue
				}
				preCommands.push(`set substitute-path ${preRomBuildPath} ${localPath}`)
			}
			for (const command of coreConfig.preCommands["dir"]) {
				const resolvedCommand = command.replace("${socSelection}", socSelection)
				const localPath = toPosixPath(`${sdkRoot}/${resolvedCommand}`)
				if (!(await fileExistsAtPath(localPath))) {
					console.warn(`[Ameba SDK] File path not found at: ${localPath}`)
					continue
				}
				preCommands.push(`dir ${localPath}`)
			}
			for (const command of coreConfig.preCommands["add-symbol-file"]) {
				const resolvedCommand = command.replace("${socSelection}", socSelection)
				const localPath = toPosixPath(`${sdkRoot}/${resolvedCommand}`)
				if (!(await fileExistsAtPath(localPath))) {
					console.warn(`[Ameba SDK] File path not found at: ${localPath}`)
					continue
				}
				preCommands.push(`add-symbol-file ${localPath}`)
			}
			for (const command of coreConfig.overrideCommands) {
				overrideCommands.push(command)
			}
		}
	}

	if (isMaster) {
		if (runToEntryPoint) {
			basicConfig.runToEntryPoint = runToEntryPoint
		}
		// Set for Launch request
		if (requestType === "launch") {
			if (icSelection === "amebalite") {
				basicConfig.overrideLaunchCommands.push("monitor mww 0x4100C25C 0x62101")
			}
			basicConfig.overrideLaunchCommands.push(`monitor ameba.${core.toLocaleLowerCase()} arp_reset assert 1`)
		}
		basicConfig.configFiles.push(configFile)
		basicConfig.openOCDPreConfigLaunchCommands.push(`set ADAPTER_TYPE ${adapterType}`)
		basicConfig.openOCDPreConfigLaunchCommands.push(`set ADAPTER_SPEED ${adapterSpeed}`)
		if (icSelection === "amebasmart") {
			const isSMPSingleCore = await isConfigSet("CONFIG_SMP_SINGLE_CORE_FOR_CA32", buildDir)
			if (isSMPSingleCore) {
				basicConfig.openOCDPreConfigLaunchCommands.push("set CHIPCORES 1")
			}
		}
		if (serverType === "openocd") {
			// Specified the gdb_port is 50000 from ride-debug when debugging from local, don't need for external
			basicConfig.openOCDPreConfigLaunchCommands.push("set GDB_PORT_SPECIFIED 1")
		}
	} else {
		basicConfig.detached = true
		basicConfig.lifecycleManagedByParent = true
	}

	if (serverType === "external") {
		basicConfig.gdbTarget = `${host}:${port}`
	}

	return basicConfig
}

// --- 辅助函数：清理监听器 ---
async function disposeGlobalListeners(controller: Controller, remoteServer?: string) {
	try {
		console.log(`[Lifecycle] Disposing ${disposables.length} listeners...`)
		disposables.forEach((d) => d.dispose())
		disposables.length = 0

		console.log("Debug batch lifecycle ended.")

		if (remoteServer) {
			try {
				const stopPromise = stopRemoteOpenocd(controller, remoteServer)
				const success = await stopPromise
				console.log(`Stop Openocd: ${success}`)
			} catch (e) {
				console.error(`Failed to stop remote OpenOCD:`, e)
			}
		}
	} catch (e) {
		console.error("Error during disposeGlobalListeners:", e)
	} finally {
		console.log("[Lifecycle] Resetting isDebugging lock.")
		isDebugging = false
	}
}

export async function amebaDebugger(controller: Controller, _request: EmptyRequest): Promise<Empty> {
	// 检查插件ride-debug是否安装
	const extensionId = "Realtek.ride-debug"
	const isResolved = await controller.amebaEnvManager.checkRideDebugExtension(extensionId)
	if (!isResolved) {
		return Empty.create({})
	}
	if (isDebugging) {
		HostProvider.window.showMessage({
			type: ShowMessageType.ERROR,
			message: "Debug is running already",
		})
		return Empty.create({})
	}
	isDebugging = true
	let remoteServer: string | undefined

	// 统一的清理函数（避免重复代码）
	const performCleanup = async () => {
		if (activeBatchSessions.size > 0) {
			console.log("Cleanup: Terminating active sessions...")
			const sessionsToStop = Array.from(activeBatchSessions.values())
			activeBatchSessions.clear()

			sessionsToStop.forEach((s) => {
				vscode.debug.stopDebugging(s).then(undefined, () => {})
			})
		}
		await disposeGlobalListeners(controller, remoteServer)
	}

	try {
		// --- 1. 各种前置校验  ---
		const icSelection = await controller.getAmebaIcSelection()
		const serialPort = await controller.getSelectedAmebaSerialPort()
		const amebaRemoteServiceVer = await controller.getAmebaRemoteServiceVer()

		if (!icSelection || !DEVICES[icSelection]) {
			throw new Error("Ameba IC not selected.")
		}

		const currentIC = DEVICES[icSelection]
		const selectedCores = Object.keys(currentIC)
		const compound = selectedCores.length > 1
		const shouldStopAll = true

		if (!selectedCores) {
			throw new Error("Ameba core not selected.")
		}
		// --- 2. 远程服务器选择 ---
		if (serialPort?.isRemote) {
			if (!amebaRemoteServiceVer) {
				throw new Error(`Ameba remote server not support remote debug for current version: ${amebaRemoteServiceVer}`)
			}

			remoteServer = serialPort.host
		}

		console.log("Parsed cores array:", selectedCores)
		console.log("Select remote server: ", remoteServer)

		// --- 3. 获取 Cores Debug 配置 ---

		const configPromises = selectedCores.map(async (core) => {
			console.log(`Core Key: ${core}, IC Name: ${icSelection}`)
			const cfg = await getAmebaDebugConfig(controller, core, compound, remoteServer)
			if (remoteServer) {
				if (currentIC[core].isMaster) {
					await startRemoteOpenocd(controller, remoteServer, cfg)
				}
			}
			return cfg
		})

		const rawConfigs = await Promise.all(configPromises)
		const validConfigs = rawConfigs.filter((c): c is vscode.DebugConfiguration => !!c)

		if (validConfigs.length !== selectedCores.length) {
			throw new Error("Failed to generate debug configuration for one or more cores. Aborting launch.")
		}

		// --- 4. 准备 Session 状态 ---
		activeBatchSessions.clear()
		const sessionStateMap = new Map<string, boolean>()
		const targetConfigNames = new Set(validConfigs.map((c) => c.name))

		// --- 5. 注册监听器 (必须在启动循环之前) ---

		// 【监听启动】：保存 Session 对象
		const startListener = vscode.debug.onDidStartDebugSession((session) => {
			// 只记录属于我们这次启动列表里的 session
			if (targetConfigNames.has(session.name)) {
				activeBatchSessions.set(session.id, session)
				console.log(`[Sync] Core ${session.name} Started`)
			}
		})

		// 【监听结束】：核心 StopAll 逻辑
		const terminateListener = vscode.debug.onDidTerminateDebugSession((session) => {
			if (activeBatchSessions.has(session.id)) {
				activeBatchSessions.delete(session.id)

				// 如果开启了 StopAll，并且还有其他幸存的 Session，停止每一个剩下的 Session
				if (shouldStopAll && activeBatchSessions.size > 0) {
					console.log(`Session ${session.name} ended. Terminating remaining sessions...`)
					const remainingSessions = Array.from(activeBatchSessions.values())
					activeBatchSessions.clear()
					remainingSessions.forEach((s) => {
						vscode.debug.stopDebugging(s).then(undefined, () => {})
					})
				}

				if (activeBatchSessions.size === 0) {
					disposeGlobalListeners(controller, remoteServer)
				}
			}
		})

		// 注册消息追踪工厂
		const trackerDisposable = vscode.debug.registerDebugAdapterTrackerFactory("*", {
			createDebugAdapterTracker(session: vscode.DebugSession) {
				return {
					onDidSendMessage: async (message) => {
						// console.log(`[Sync] Core ${session.name} message type: ${JSON.stringify(message, null, 2)}`)
						if (message.type === "event") {
							if (message.event === "stopped") {
								const isMyBatch = targetConfigNames.has(session.name)
								if (!isMyBatch) {
									return
								}
								// 2. 【关键替换】用 Session ID 判断是否属于当前管理的批次
								if (!activeBatchSessions.has(session.id)) {
									activeBatchSessions.set(session.id, session)
								}

								// 3. 检查停止原因
								// 'entry' 是标准的 "RunToEntryPoint" 原因
								const stopReason = message.body.reason

								console.log(`[Sync] Core ${session.name} stopped. Reason: ${stopReason}`)
								sessionStateMap.set(session.id, true)

								if (stopReason !== "entry" && stopReason !== "breakpoint") {
									return
								}

								const isMaster = await getCoreMasterStatus(session.name)
								const isLaunch = session.configuration.request === "launch"
								const isRunToEntryPoint = session.configuration.runToEntryPoint
								if (isMaster && isLaunch && isRunToEntryPoint) {
									console.log(`[Sync] Primary core hit Entry Point. Pausing others...`)
									for (const [otherId, otherSession] of activeBatchSessions) {
										if (!targetConfigNames.has(otherSession.name)) {
											continue
										}

										if (otherId === session.id) {
											continue
										}

										try {
											if (!sessionStateMap.get(session.id)) {
												console.log(`[Sync] Sending SIGINT (Pause) to ${otherSession.name}`)
												await otherSession.customRequest("pause")
											}
										} catch (e) {
											console.warn(`[Sync] Failed to pause ${otherSession.name}:`, e)
										}
									}
								} else {
									console.log(`-> [Sync] Master core is ready. Handling ${session.name} auto-run behavior...`)
								}
							} else if (message.event === "continued") {
								sessionStateMap.set(session.id, false)
							}
						}
					},
					onWillStartSession: () => {
						sessionStateMap.set(session.id, false)
					},
					onWillStopSession: () => {
						sessionStateMap.delete(session.id)
					},
				}
			},
		})

		// 注册myDebug.doTerminate命令，当远程debug时，Openocd退出同时发命令给UI，强制退出debug sessions
		console.log("[myDebug.doTerminate] Registering Command for this session")

		const terminateCommand = vscode.commands.registerCommand("myDebug.doTerminate", (message: string, sourceIp?: string) => {
			console.log(`[myDebug.doTerminate] Recv: ${message}`)
			console.log(`[myDebug.doTerminate] Active session: ${activeBatchSessions.size}`)

			// 执行停止调试等操作
			if (activeBatchSessions.size > 0) {
				activeBatchSessions.forEach((s) => {
					console.log(`[myDebug.doTerminate] Stop session: ${s.name}`)
					vscode.debug.stopDebugging(s)
				})
				activeBatchSessions.clear()
				disposeGlobalListeners(controller, remoteServer)
			}
		})
		disposables.push(terminateCommand)
		disposables.push(startListener, terminateListener, trackerDisposable)

		await vscode.commands.executeCommand("workbench.view.debug")

		// --- 6. 执行启动 ---
		const startPromises = validConfigs.map((config) => vscode.debug.startDebugging(undefined, config))
		const results = await Promise.all(startPromises)

		results.forEach((success, index) => {
			if (!success) {
				const failedConfigName = validConfigs[index].name
				throw new Error(`Failed to launch: ${failedConfigName}`)
			}
		})
	} catch (error) {
		console.error("Failed to execute amebaDebugger command:", error)
		const errorMessage = error instanceof Error ? error.message : String(error)
		HostProvider.window.showMessage({
			type: ShowMessageType.ERROR,
			message: `An error occurred during the debugger process: ${errorMessage}`,
		})

		await performCleanup()
	}
	return Empty.create({})
}
