import { ShowMessageType } from "@shared/proto/host/window"
import axios from "axios"
import { exec } from "child_process"
import extract from "extract-zip"
import { createWriteStream } from "fs"
import fs from "fs/promises"
import * as os from "os"
import * as path from "path"
import * as tar from "tar"
import * as vscode from "vscode"
import { Controller } from "@/core/controller" // 為了型別提示
import { HostProvider } from "@/hosts/host-provider"
import { AmebaExample, EXAMPLE_LOGICAL_SEARCH_PATHS } from "@/shared/amebaInfo"
import { fileExistsAtPath } from "@/utils/fs"

const AMEBA_SDK_MARKERS = ["Realtek_Disclaimer-2019.pdf", "env.bat", "env.sh", "ameba.py"]
const AMEBA_SDK_MARKERS_COMPATIBLE = ["Realtek_Disclaimer-2019.pdf", "ameba.bat", "ameba.sh"]
const IGNORED_DIRS = new Set([".git", ".venv", "build"])

interface DownloadSource {
	label: string // 用於在下拉選單中顯示的名稱
	description?: string // 可選的描述
	url: string // 實際的下載連結
}

export class AmebaEnvManager {
	private controller: Controller
	private prebuiltsReminderTimer: NodeJS.Timeout | undefined
	private isPrebuiltsReminderActive: boolean = false
	private venvReminderTimer: NodeJS.Timeout | undefined
	private isVenvReminderActive: boolean = false
	private isRideDebugInstalling: boolean = false

	private activeExampleRoots: { [key: string]: string } = {}

	constructor(controller: Controller) {
		this.controller = controller
	}

	public dispose(): void {
		this.stopPrebuiltsReminder()
		this.stopVenvReminder()
	}

	// --- Public API ---
	public async runDetectionAndSetup(): Promise<void> {
		this.stopPrebuiltsReminder()
		this.stopVenvReminder()

		const response = await HostProvider.workspace.getWorkspacePaths({})
		const workspaceFolders = response.paths
		if (!workspaceFolders || workspaceFolders.length === 0) {
			console.log("[Ameba SDK] No workspace folder open. Skipping auto-detection.")
			await this.controller.setAmebaSdkRoot(undefined)
			await this.controller.setAmebaToolChainEnv(undefined)
			await this.controller.setAmebaIcVariants([])
			await this.controller.setAmebaSdkVersion(undefined)
			await this.controller.setAmebaSdkDocLink(undefined)
			await this.controller.postStateToWebview()
			return
		}

		const rootPath = workspaceFolders[0]
		const foundSdkPath = await this.findAmebaSdkRoot(rootPath)

		await this.controller.setAmebaSdkRoot(foundSdkPath)

		if (foundSdkPath) {
			const version = await this.parseAmebaRtosVersion(foundSdkPath)
			const docLink = await this.parseAmebaRtosDocLink(foundSdkPath)
			const variants = await this.getAmebaIcVariantsFromSdk(foundSdkPath)
			const examples = await this.parseAmebaExamplesRecursively(foundSdkPath)
			await this.controller.setAmebaSdkVersion(version)
			await this.controller.setAmebaSdkDocLink(docLink)
			await this.controller.setAmebaIcVariants(variants)
			await this.controller.setAmebaExamples(examples)
			await this.checkAndSetupAmebaToolChainEnv(foundSdkPath)
		} else {
			await this.controller.setAmebaToolChainEnv(undefined)
			await this.controller.setAmebaSdkVersion(undefined)
			await this.controller.setAmebaSdkDocLink(undefined)
			await this.controller.setAmebaIcVariants([])
			await this.controller.setAmebaExamples([])
			//HostProvider.window.showMessage({
			//	type: ShowMessageType.WARNING,
			//	message: "Ameba SDK not found in the workspace. Please open an Ameba SDK project or set the path manually.",
			//})
		}
		await this.controller.postStateToWebview()
	}

	// --- Private Implementation Details ---
	// 辅助函数，用于比较版本号
	private isVersionLessThan(installed: string, required: string): boolean {
		const parseVersion = (version: string) => version.split(".").map(Number)
		const [installedMajor, installedMinor, installedPatch] = parseVersion(installed)
		const [requiredMajor, requiredMinor, requiredPatch] = parseVersion(required)

		return (
			installedMajor < requiredMajor ||
			(installedMajor === requiredMajor && installedMinor < requiredMinor) ||
			(installedMajor === requiredMajor && installedMinor === requiredMinor && installedPatch < requiredPatch)
		)
	}

	private async checkExtensionDependencies(extensionId: string): Promise<boolean> {
		let rideDebugExtension = vscode.extensions.getExtension(extensionId)
		const requiredVersion = "1.4.5"
		if (this.isRideDebugInstalling) {
			HostProvider.window.showMessage({
				type: ShowMessageType.INFORMATION,
				message: `${extensionId} is installing...`,
			})
			return false
		}
		this.isRideDebugInstalling = true
		if (!rideDebugExtension) {
			const installButton = "Install Ride Debugger"
			const cancelButton = "Cancel"
			const response = await HostProvider.window.showMessage({
				type: ShowMessageType.INFORMATION,
				message: `Extension "${extensionId}" is not installed.`,
				options: {
					modal: false,
					detail: `Extension "${extensionId}" is required for Ameba Debug. Would you like to install it now?`,
					items: [installButton, cancelButton],
				},
			})

			if (response.selectedOption === installButton) {
				console.log(`[Ameba Env] Extension "${extensionId}" is missing. Installing...`)

				try {
					await vscode.commands.executeCommand("workbench.extensions.installExtension", extensionId)

					rideDebugExtension = vscode.extensions.getExtension(extensionId)

					if (!rideDebugExtension) {
						throw new Error(`[Ameba Env] Failed to find "${extensionId}" after installation.`)
					}

					console.log(`[Ameba Env] "${extensionId}" installed successfully.`)
					HostProvider.window.showMessage({
						type: ShowMessageType.INFORMATION,
						message: `Extension "${extensionId}" installed successfully.`,
					})
				} catch (err) {
					throw new Error(`[Ameba Env] Failed to install "${extensionId}": ${err.message}`)
				}
			} else {
				this.isRideDebugInstalling = false
				console.warn(`[Ameba Env] User chose not to install "${extensionId}".`)
				return false
			}
		} else {
			// 检查版本号是否符合要求
			const installedVersion = rideDebugExtension.packageJSON.version
			if (this.isVersionLessThan(installedVersion, requiredVersion)) {
				console.warn(
					`[Ameba Env] "${extensionId}" version ${installedVersion} is lower than required version ${requiredVersion}. Please reinstall.`,
				)
				const reInstallButton = "Uninstall and reinstall"
				const cancelButton = "Cancel"
				const response = await HostProvider.window.showMessage({
					type: ShowMessageType.INFORMATION,
					message: `Extension "${extensionId}" version ${installedVersion} is lower than the required version ${requiredVersion}. Do you want to uninstall and reinstall it?`,
					options: {
						modal: false,
						detail: `Extension "${extensionId}" is required for Ameba Debug. Would you like to install it now?`,
						items: [reInstallButton, cancelButton],
					},
				})

				if (response.selectedOption === reInstallButton) {
					try {
						// 执行卸载命令
						await vscode.commands.executeCommand("workbench.extensions.uninstallExtension", extensionId)
						console.log(`[Ameba Env] "${extensionId}" has been uninstalled. Reinstalling now...`)
						await vscode.commands.executeCommand("workbench.extensions.installExtension", extensionId)
						rideDebugExtension = vscode.extensions.getExtension(extensionId)
						if (!rideDebugExtension) {
							throw new Error(`[Ameba Env] Failed to find "${extensionId}" after reinstallation.`)
						}
						console.log(`[Ameba Env] "${extensionId}" reinstalled successfully.`)
						HostProvider.window.showMessage({
							type: ShowMessageType.INFORMATION,
							message: `Extension "${extensionId}" reinstalled successfully.`,
						})
					} catch (err) {
						throw new Error(`[Ameba Env] Error occurred during reinstallation of "${extensionId}": ${err.message}`)
					}
				} else {
					this.isRideDebugInstalling = false
					console.warn(`[Ameba Env] User chose not to reinstall "${extensionId}".`)
					return false
				}
			}
		}

		if (rideDebugExtension && !rideDebugExtension.isActive) {
			try {
				await rideDebugExtension.activate()
				console.log(`"${extensionId}" activated`)
			} catch (err) {
				throw new Error(`[Ameba Env] Failed to activate "${extensionId}": ${err.message}`)
			}
		}
		this.isRideDebugInstalling = false
		return true
	}

	public async checkRideDebugExtension(extensionId: string): Promise<boolean> {
		try {
			return await this.checkExtensionDependencies(extensionId)
		} catch (error) {
			this.isRideDebugInstalling = false
			console.error(`Failed to check ${extensionId}, error: ${error}`)
			const errorMessage = error instanceof Error ? error.message : String(error)
			HostProvider.window.showMessage({
				type: ShowMessageType.ERROR,
				message: `Failed to check ${extensionId}: ${errorMessage}`,
			})
		}
		return false
	}

	private async findAmebaSdkRoot(searchDir: string): Promise<string | undefined> {
		console.log(`[Ameba SDK] Starting search in: ${searchDir}`)
		const queue: string[] = [searchDir]
		const visited = new Set<string>()

		while (queue.length > 0) {
			const currentDir = queue.shift()!
			if (visited.has(currentDir)) {
				continue
			}
			visited.add(currentDir)

			if (await this.isValidAmebaSdkDir(currentDir)) {
				console.log(`[Ameba SDK] Found valid SDK root at: ${currentDir}`)
				return currentDir
			}

			try {
				const entries = await fs.readdir(currentDir, { withFileTypes: true })
				for (const entry of entries) {
					if (entry.isDirectory() && !IGNORED_DIRS.has(entry.name)) {
						queue.push(path.join(currentDir, entry.name))
					}
				}
			} catch (_error) {
				// 忽略错误
			}
		}

		console.log(`[Ameba SDK] Search finished. No SDK root found in: ${searchDir}`)
		return undefined
	}

	public async isEnvShValid(dirPath: string): Promise<boolean> {
		const checks = AMEBA_SDK_MARKERS.map((markerFile) => fileExistsAtPath(path.join(dirPath, markerFile)))
		const results = await Promise.all(checks)
		return results.every(Boolean)
	}

	private async isValidAmebaSdkDir(dirPath: string): Promise<boolean> {
		try {
			const isValid = await this.isEnvShValid(dirPath)
			// Compatible for ameba.bat
			this.controller.setAmebaEnvValid(isValid)
			if (!isValid) {
				const checksCom = AMEBA_SDK_MARKERS_COMPATIBLE.map((markerFile) =>
					fileExistsAtPath(path.join(dirPath, markerFile)),
				)
				const resultsCom = await Promise.all(checksCom)
				return resultsCom.every(Boolean)
			}
			return isValid
		} catch (_error) {
			return false
		}
	}

	private async parseAmebaRtosDocLink(sdkRoot: string): Promise<string | undefined> {
		const versionFilePath = path.join(sdkRoot, "component", "soc", "common", "include", "ameba_rtos_version.h")
		try {
			if (!(await fileExistsAtPath(versionFilePath))) {
				console.warn(`[Ameba SDK] Version file not found at: ${versionFilePath}`)
				return undefined
			}

			const content = await fs.readFile(versionFilePath, "utf-8")
			const docLinkMatch = content.match(/\/\*\s*Doc Link:\s*(https?:\/\/[^\s*]+)\s*\*\//)

			if (docLinkMatch) {
				const docLink = docLinkMatch[1]
				console.log(`[Ameba SDK] Parsed SDK doc link: ${docLink}`)
				return docLink
			}

			console.warn(`[Ameba SDK] Could not parse doc link from ${versionFilePath}`)
			return undefined
		} catch (_error) {
			console.error(`[Ameba SDK] Error reading or parsing version file:`, _error)
			return undefined
		}
	}

	private async parseAmebaRtosVersion(sdkRoot: string): Promise<string | undefined> {
		const versionFilePath = path.join(sdkRoot, "component", "soc", "common", "include", "ameba_rtos_version.h")
		try {
			if (!(await fileExistsAtPath(versionFilePath))) {
				console.warn(`[Ameba SDK] Version file not found at: ${versionFilePath}`)
				return undefined
			}

			const content = await fs.readFile(versionFilePath, "utf-8")
			const majorMatch = content.match(/#define\s+AMEBA_RTOS_VERSION_MAJOR\s+(\d+)/)
			const minorMatch = content.match(/#define\s+AMEBA_RTOS_VERSION_MINOR\s+(\d+)/)
			const patchMatch = content.match(/#define\s+AMEBA_RTOS_VERSION_PATCH\s+(\d+)/)

			if (majorMatch && minorMatch && patchMatch) {
				const version = `${majorMatch[1]}.${minorMatch[1]}.${patchMatch[1]}`
				console.log(`[Ameba SDK] Parsed SDK version: ${version}`)
				return version
			}

			console.warn(`[Ameba SDK] Could not parse version numbers from ${versionFilePath}`)
			return undefined
		} catch (_error) {
			console.error(`[Ameba SDK] Error reading or parsing version file:`, _error)
			return undefined
		}
	}

	private async getAmebaIcVariantsFromSdk(sdkRoot: string): Promise<string[]> {
		try {
			const entries = await fs.readdir(sdkRoot, { withFileTypes: true })
			const variants = entries
				.filter((entry) => entry.isDirectory() && entry.name.endsWith("_gcc_project"))
				.map((entry) => entry.name.replace("_gcc_project", ""))
				.sort()

			console.log(`[Ameba SDK] Found IC variants: [${variants.join(", ")}]`)
			// New soc project path
			const socDir = path.join(sdkRoot, "component/soc")
			if (await fileExistsAtPath(socDir)) {
				const socEntries = await fs.readdir(socDir, { withFileTypes: true })
				const socVariants = socEntries
					.filter((entry) => entry.isDirectory())
					.filter((entry) => /^ameba|^RTL/.test(entry.name))
					.map((entry) => entry.name)
					.sort()

				console.log(`[Ameba SDK] Found SoC variants: [${socVariants.join(", ")}]`)
				return socVariants
			}
			return variants
		} catch (_error) {
			console.error(`[Ameba SDK] Failed to read IC variants from ${sdkRoot}:`, _error)
			return []
		}
	}

	private async checkAndSetupAmebaToolChainEnv(sdkRoot: string): Promise<void> {
		const platform = process.platform
		const envValid = await this.controller.getAmebaEnvValid(sdkRoot)
		let scriptName: string,
			urlVarName: string,
			aliyunUrlVarName: string,
			prebuiltDirPrefix: string,
			defaultToolchainDir: string

		if (platform === "win32") {
			scriptName = envValid ? "env.bat" : "ameba.bat"
			urlVarName = "PREBUILTS_WIN_URL"
			aliyunUrlVarName = "PREBUILTS_WIN_URL_ALIYUN"
			prebuiltDirPrefix = "prebuilts-win"
			defaultToolchainDir = "C:\\rtk-toolchain"
		} else if (platform === "linux") {
			scriptName = envValid ? "env.sh" : "ameba.sh"
			urlVarName = "PREBUILTS_LINUX_URL"
			aliyunUrlVarName = "PREBUILTS_LINUX_URL_ALIYUN"
			prebuiltDirPrefix = "prebuilts-linux"
			defaultToolchainDir = "/opt/rtk-toolchain"
		} else {
			console.log(`[Ameba Env] Skipping PreBuilts check on unsupported platform: ${platform}.`)
			return
		}

		const scriptPath = path.join(sdkRoot, scriptName)
		if (!(await fileExistsAtPath(scriptPath))) {
			console.warn(`[Ameba Env] ${scriptName} not found in ${sdkRoot}. Cannot check environment.`)
			await this.controller.setAmebaToolChainEnv(undefined)
			return
		}

		try {
			const content = await fs.readFile(scriptPath, "utf-8")
			const parseVar = (varName: string): string | undefined => {
				const regex =
					platform === "win32" ? new RegExp(`set\\s+"?${varName}=(.*?)"?$`, "im") : new RegExp(`^${varName}=(.*)$`, "m")
				const match = content.match(regex)
				return match ? match[1].trim().replace(/['"]/g, "") : undefined
			}

			const prebuiltsVersion = parseVar("PREBUILTS_VERSION")
			const prebuiltsUrl = parseVar(urlVarName)
			const prebuiltsUrlAliyun = parseVar(aliyunUrlVarName)

			if (!prebuiltsVersion || !(prebuiltsUrl || prebuiltsUrlAliyun)) {
				console.error(`[Ameba Env] Could not parse required variables from ${scriptName}.`)
				await this.controller.setAmebaToolChainEnv(undefined)
				return
			}

			//const envVarPath = process.env.RTK_TOOLCHAIN_DIR
			let envVarPath = process.env.RTK_TOOLCHAIN_DIR
			let sourceType = "process.env"

			if (!envVarPath && platform !== "win32") {
				console.log("[Ameba Env] 'RTK_TOOLCHAIN_DIR' not found in process.env. Trying interactive shell fallback...")
				envVarPath = await this.getEnvVarFromInteractiveShell("RTK_TOOLCHAIN_DIR")
				if (envVarPath) {
					sourceType = "Interactive Shell Fallback"
				}
			}

			console.log(`[Ameba Env] Source of RTK_TOOLCHAIN_DIR: ${sourceType}`)

			const baseToolchainDir = envVarPath || defaultToolchainDir

			console.log(`[Ameba Env] envVarPath: "${envVarPath}" "${defaultToolchainDir}"`)
			let expandedBaseToolchainDir = baseToolchainDir
			if (platform !== "win32" && baseToolchainDir.startsWith("~")) {
				expandedBaseToolchainDir = path.join(os.homedir(), baseToolchainDir.substring(1))
				console.log(`[Ameba Env] Expanded toolchain path from "${baseToolchainDir}" to "${expandedBaseToolchainDir}"`)
			}

			const prebuiltsDir = path.join(expandedBaseToolchainDir, `${prebuiltDirPrefix}-${prebuiltsVersion}`)

			if (await fileExistsAtPath(prebuiltsDir)) {
				console.log(`[Ameba Env] Toolchain Dir found at: ${prebuiltsDir}`)
				this.stopPrebuiltsReminder()
				this.controller.setAmebaPrebuiltsDir(prebuiltsDir)
				const venvPath = path.join(sdkRoot, ".venv")
				if (!(await fileExistsAtPath(venvPath))) {
					console.log(`[Ameba Env] Toolchain found, but .venv is missing in ${sdkRoot}.`)
					if (this.isVenvReminderActive) {
						console.log("[Ameba Env] .venv reminder loop is already active. Skipping new prompt.")
						return
					}
					this.isVenvReminderActive = true
					console.log("[Ameba Env] Starting .venv setup reminder loop.")
					await this.promptAndRemindToSetupVenv(sdkRoot, baseToolchainDir, prebuiltsDir, platform)
				} else {
					console.log(`[Ameba Env] Toolchain and .venv found. Environment is ready`)
					this.stopVenvReminder()
					await this.controller.setAmebaToolChainEnv(baseToolchainDir)
				}
			} else {
				console.log(`[Ameba Env] Toolchain Dir not found at: ${prebuiltsDir}`)
				await this.controller.setAmebaToolChainEnv(undefined)
				if (this.isPrebuiltsReminderActive) {
					console.log("[Ameba Env] Reminder loop is already active. Skipping new prompt.")
					return
				}
				this.isPrebuiltsReminderActive = true
				console.log("[Ameba Env] Starting prebuilts installation reminder loop.")
				const urls: string[] = []
				const sources: DownloadSource[] = []
				if (prebuiltsUrl) {
					sources.push({
						label: "GitHub",
						description: "(Recommended for users outside of China)",
						url: prebuiltsUrl,
					})
				}
				if (prebuiltsUrlAliyun) {
					//urls.push(prebuiltsUrlAliyun)
					sources.push({
						label: "Aliyun",
						description: "(Recommended for users in China Mainland)",
						url: prebuiltsUrlAliyun,
					})
				}
				this.promptAndRemindToInstallPrebuilts(
					prebuiltsVersion,
					expandedBaseToolchainDir,
					sources,
					prebuiltsDir,
					sdkRoot,
					platform,
				)
			}
		} catch (error) {
			console.error(`Error checking Ameba SDK toolchain for ${platform}:`, error)
			HostProvider.window.showMessage({ type: ShowMessageType.ERROR, message: "Failed to check Ameba SDK toolchain." })
			await this.controller.setAmebaToolChainEnv(undefined)
		}
	}

	public stopPrebuiltsReminder(): void {
		if (this.prebuiltsReminderTimer) {
			clearTimeout(this.prebuiltsReminderTimer)
			this.prebuiltsReminderTimer = undefined
		}
		if (this.isPrebuiltsReminderActive) {
			this.isPrebuiltsReminderActive = false
			console.log("[Ameba Env] Prebuilts installation reminder loop stopped.")
		}
	}

	public stopVenvReminder(): void {
		if (this.venvReminderTimer) {
			clearTimeout(this.venvReminderTimer)
			this.venvReminderTimer = undefined
		}
		if (this.isVenvReminderActive) {
			this.isVenvReminderActive = false
			console.log("[Ameba Env] Python .venv setup reminder loop stopped.")
		}
	}

	private async promptAndRemindToInstallPrebuilts(
		version: string,
		baseToolchainDir: string,
		sources: DownloadSource[],
		finalDirPath: string,
		sdkRoot: string,
		platform: NodeJS.Platform,
	): Promise<void> {
		if (!this.isPrebuiltsReminderActive) {
			return
		}
		if (await fileExistsAtPath(finalDirPath)) {
			console.log("[Ameba Env] Prebuilts found during reminder check. Stopping loop.")
			this.stopPrebuiltsReminder()
			await this.checkAndSetupAmebaToolChainEnv(sdkRoot)
			return
		}

		if (sources.length === 0) {
			console.error("[Ameba Env] No download URLs found for prebuilts. Cannot prompt for installation.")
			this.stopPrebuiltsReminder()
			return
		}
		const buttonItems = sources.map((source) => `Install from ${source.label}`)

		const response = await HostProvider.window.showMessage({
			type: ShowMessageType.INFORMATION,
			message: `Ameba Prebuilts (v${version}) is not found. Do you want to download and install it to ${baseToolchainDir}?`,
			options: {
				modal: false,
				items: buttonItems,
			},
		})
		if (response.selectedOption) {
			this.stopPrebuiltsReminder()

			// 3. 從點擊的按鈕文字中找出對應的下載來源
			const selectedSource = sources.find((source) => response.selectedOption === `Install from ${source.label}`)

			if (selectedSource) {
				console.log(`[Ameba Env] User selected to install from ${selectedSource.label}, URL:${selectedSource.url}.`)
				// 將選擇的單一 URL 放入陣列，以符合 downloadAndInstallPrebuilts 的參數格式
				await this.downloadAndInstallPrebuilts([selectedSource.url], baseToolchainDir, finalDirPath, sdkRoot, platform)
			} else {
				// 理論上不應該發生，但作為防禦性程式設計
				console.log("[Ameba Env] Could not match selected option to a download source.")
				// 可以選擇重新觸發提示
				if (!this.isPrebuiltsReminderActive) {
					this.isPrebuiltsReminderActive = true
					this.promptAndRemindToInstallPrebuilts(version, baseToolchainDir, sources, finalDirPath, sdkRoot, platform)
				}
			}
		} else {
			// --- 修改結束 ---

			// 使用者關閉了通知，沒有做任何選擇
			if (this.isPrebuiltsReminderActive) {
				console.log("[Ameba Env] User dismissed the prompt. Will remind again in 20 seconds.")
				if (this.prebuiltsReminderTimer) {
					clearTimeout(this.prebuiltsReminderTimer)
				}
				this.prebuiltsReminderTimer = setTimeout(
					() =>
						this.promptAndRemindToInstallPrebuilts(
							version,
							baseToolchainDir,
							sources,
							finalDirPath,
							sdkRoot,
							platform,
						),
					20_000,
				)
			}
		}
	}

	private async promptAndRemindToSetupVenv(
		sdkRoot: string,
		baseToolchainDir: string,
		finalPrebuiltsPath: string,
		platform: NodeJS.Platform,
	): Promise<void> {
		if (!this.isVenvReminderActive) {
			return
		}
		const venvPath = path.join(sdkRoot, ".venv")
		if (await fileExistsAtPath(venvPath)) {
			console.log("[Ameba Env] .venv found during reminder check. Stopping loop.")
			this.stopVenvReminder()
			await this.controller.setAmebaToolChainEnv(baseToolchainDir)
			return
		}
		const response = await HostProvider.window.showMessage({
			type: ShowMessageType.INFORMATION,
			message: "Python virtual environment (.venv) is not found in Ameba SDK folder.",
			options: {
				modal: false,
				detail: "This is required for building and other tasks. Would you like to set it up now?",
				items: ["Setup Now"],
			},
		})
		if (response.selectedOption === "Setup Now") {
			this.stopVenvReminder()
			try {
				await vscode.window.withProgress(
					{
						location: vscode.ProgressLocation.Notification,
						title: "Setting up Python Environment",
						cancellable: true,
					},
					async (progress, token) => {
						await this.setupPythonEnvironment(sdkRoot, finalPrebuiltsPath, platform, progress, token)
					},
				)
				HostProvider.window.showMessage({
					type: ShowMessageType.INFORMATION,
					message: "Ameba Python virtual environment created successfully.",
				})
				await this.controller.setAmebaToolChainEnv(baseToolchainDir)
			} catch (_error) {
				const errorMessage = _error instanceof Error ? _error.message : String(_error)
				console.error("Failed to setup Ameba Python environment:", errorMessage)
				HostProvider.window.showMessage({
					type: ShowMessageType.ERROR,
					message: `Failed to create Ameba Python virtual environment: ${errorMessage}`,
				})
				if (!this.isVenvReminderActive) {
					this.isVenvReminderActive = true
					this.promptAndRemindToSetupVenv(sdkRoot, baseToolchainDir, finalPrebuiltsPath, platform)
				}
			}
		} else {
			if (this.isVenvReminderActive) {
				console.log("[Ameba Env] User dismissed the .venv setup prompt. Will remind again in 20 seconds.")
				if (this.venvReminderTimer) {
					clearTimeout(this.venvReminderTimer)
				}
				this.venvReminderTimer = setTimeout(
					() => this.promptAndRemindToSetupVenv(sdkRoot, baseToolchainDir, finalPrebuiltsPath, platform),
					20_000,
				)
			}
		}
	}

	private async downloadAndInstallPrebuilts(
		urls: string[],
		targetUnzipDir: string,
		finalDirPath: string,
		sdkRoot: string,
		platform: NodeJS.Platform,
	): Promise<void> {
		let lastError: any | undefined
		const isWindows = platform === "win32"
		for (const url of urls) {
			try {
				await vscode.window.withProgress(
					{
						location: vscode.ProgressLocation.Notification,
						title: "Installing Ameba Environment",
						cancellable: true,
					},
					async (progress, token) => {
						token.onCancellationRequested(() => console.log("User cancelled the environment installation."))
						progress.report({ message: `Downloading from ${new URL(url).hostname}...`, increment: 0 })
						const tempDir = await this.controller.ensureCacheDirectoryExists()
						const archiveFileName = path.basename(url)
						const tempArchivePath = path.join(tempDir, archiveFileName)
						const writer = createWriteStream(tempArchivePath)
						let lastDownloadPercent = 0
						const response = await axios({
							method: "get",
							url: url,
							responseType: "stream",
							onDownloadProgress: (e) => {
								if (e.total && !token.isCancellationRequested) {
									const percent = Math.floor((e.loaded / e.total) * 50)
									const increment = percent - lastDownloadPercent
									if (increment > 0) {
										const speed = e.rate ? `${(e.rate / 1024 / 1024).toFixed(2)} MB/s` : ""
										progress.report({ increment, message: `Downloading... ${speed}` })
										lastDownloadPercent = percent
									}
								}
							},
						})
						response.data.pipe(writer)
						await new Promise<void>((resolve, reject) => {
							writer.on("finish", resolve)
							writer.on("error", reject)
							token.onCancellationRequested(() => {
								writer.close()
								reject(new Error("Download cancelled by user."))
							})
						})
						if (token.isCancellationRequested) {
							await fs.unlink(tempArchivePath).catch(() => {})
							return
						}

						try {
							progress.report({ increment: 0, message: `Extracting ${archiveFileName}...` })
							await fs.mkdir(targetUnzipDir, { recursive: true })
							if (archiveFileName.endsWith(".zip")) {
								await extract(tempArchivePath, { dir: targetUnzipDir })
							} else if (archiveFileName.endsWith(".tar.gz")) {
								await tar.x({ file: tempArchivePath, cwd: targetUnzipDir })
							} else {
								throw new Error(`Unsupported archive format: ${archiveFileName}`)
							}
							progress.report({ increment: 20, message: "Extraction complete." })
						} catch (extractError: any) {
							const userMessage = `Failed to create directory or extract archive to "${targetUnzipDir}".\n\nReason: ${extractError.message}.\n\nThis is likely a file permission issue. Please check if you have write access to the destination or run VS Code with administrator/sudo rights.`

							HostProvider.window.showMessage({
								type: ShowMessageType.ERROR,
								message: userMessage,
							})
							console.error(`[Ameba Env] Critical error during extraction:`, extractError)

							// 【關鍵修正 1】給錯誤物件增加一個標記
							extractError.isHandled = true

							throw extractError // 繼續拋出以中斷流程
						}

						await fs.unlink(tempArchivePath)
						if (token.isCancellationRequested) {
							return
						}
						if (!isWindows) {
							progress.report({ message: "Setting permissions..." })
							console.log(`[Ameba Env] Applying executable permissions to ${finalDirPath}`)
							const channel = vscode.window.createOutputChannel("Ameba Environment Setup")
							channel.show(true)
							try {
								await this.executeCommandInOutputChannel(`chmod -R +x "${finalDirPath}"`, channel)
							} catch (permError) {
								console.error("Failed to set permissions, continuing anyway.", permError)
								channel.appendLine(
									`[Warning] Failed to set permissions for ${finalDirPath}. You may need to set them manually.`,
								)
								throw permError
							}
						}
						await this.setupPythonEnvironment(sdkRoot, finalDirPath, platform, progress, token)
						if (token.isCancellationRequested) {
							return
						}
						HostProvider.window.showMessage({
							type: ShowMessageType.INFORMATION,
							message: `Ameba toolchain and Python environment installed successfully at ${finalDirPath}`,
						})
						await this.controller.setAmebaToolChainEnv(targetUnzipDir)
					},
				)
				return
			} catch (_error: any) {
				console.error(`Failed to download or install from ${url}:`, _error)
				lastError = _error

				// 【關鍵修正 2】如果錯誤已被內部處理，立即中斷 for 迴圈
				// 因為權限問題是本地問題，嘗試其他下載 URL 也無濟於事
				if (lastError?.isHandled) {
					break
				}
			}
		}
		if (lastError && !lastError.isHandled) {
			HostProvider.window.showMessage({
				type: ShowMessageType.ERROR,
				message: `Failed to install Ameba toolchain. An unexpected error occurred: ${lastError.message}`,
			})
		}

		// 無論成功或失敗，如果工具鏈狀態不確定，都應重置
		if (lastError) {
			await this.controller.setAmebaToolChainEnv(undefined)
		}
	}

	private async setupPythonEnvironment(
		sdkRoot: string,
		toolchainDir: string,
		platform: NodeJS.Platform,
		progress: vscode.Progress<{ message?: string; increment?: number }>,
		token: vscode.CancellationToken,
	): Promise<void> {
		const channel = vscode.window.createOutputChannel("Ameba Environment Setup")
		channel.show(true)

		const isWindows = platform === "win32"
		const venvPath = path.join(sdkRoot, ".venv")
		const requirementsPath = path.join(sdkRoot, "tools", "requirements.txt")

		let pythonExecutablePath: string

		if (isWindows) {
			const pythonFolderName = "python3"
			const pythonExeName = "python.exe"
			pythonExecutablePath = path.join(toolchainDir, pythonFolderName, pythonExeName)

			channel.appendLine(`[Info] Platform is Windows. Verifying portable Python at: ${pythonExecutablePath}`)
			if (!(await fileExistsAtPath(pythonExecutablePath))) {
				throw new Error(
					`Portable Python not found at: ${pythonExecutablePath}. Please ensure the toolchain is installed correctly.`,
				)
			}
			channel.appendLine(`[Info] Portable Python found.`)
		} else {
			pythonExecutablePath = "python3"
			channel.appendLine(`[Info] Platform is ${platform}. Attempting to use system command: '${pythonExecutablePath}'`)

			try {
				await this.executeCommandInOutputChannel(`${pythonExecutablePath} --version`, channel)
				channel.appendLine(`[Info] System command '${pythonExecutablePath}' is available.`)
			} catch (_error) {
				channel.appendLine(`[Error] System command '${pythonExecutablePath}' not found or failed to execute.`)
				channel.appendLine(
					`[Info] Please make sure Python 3 is installed and '${pythonExecutablePath}' is in your system's PATH.`,
				)
				throw new Error(`System command '${pythonExecutablePath}' is not available. Please install Python 3.`)
			}
		}

		if (!(await fileExistsAtPath(requirementsPath))) {
			channel.appendLine(`[Warning] requirements.txt not found at: ${requirementsPath}. Skipping dependency installation.`)
			return
		}

		if (token.isCancellationRequested) {
			return
		}

		progress.report({ increment: 15, message: "Cleaning up old environment..." })
		channel.appendLine(`\n[Step 1/3] Removing existing .venv directory at ${venvPath}...`)
		if (await fileExistsAtPath(venvPath)) {
			await fs.rm(venvPath, { recursive: true, force: true })
		}
		channel.appendLine("Cleanup complete.")

		if (token.isCancellationRequested) {
			return
		}

		progress.report({ increment: 25, message: "Creating Python virtual environment..." })
		channel.appendLine("\n[Step 2/3] Creating new Python virtual environment...")
		const venvModuleName = isWindows ? "virtualenv" : "venv"
		const createVenvCommand = `"${pythonExecutablePath}" -m ${venvModuleName} "${venvPath}"`
		await this.executeCommandInOutputChannel(createVenvCommand, channel)

		if (token.isCancellationRequested) {
			return
		}

		progress.report({ increment: 20, message: "Installing dependencies..." })
		channel.appendLine("\n[Step 3/3] Installing dependencies from requirements.txt...")
		const venvPythonPath = path.join(venvPath, isWindows ? "Scripts" : "bin", "python")
		const installDepsCommand = `"${venvPythonPath}" -m pip install -r "${requirementsPath}"`
		await this.executeCommandInOutputChannel(installDepsCommand, channel)

		channel.appendLine("\nPython virtual environment setup complete!")
		progress.report({ increment: 5, message: "Setup complete!" })
	}

	private executeCommandInOutputChannel(
		command: string,
		channel: vscode.OutputChannel,
		options?: { cwd?: string },
	): Promise<void> {
		return new Promise((resolve, reject) => {
			channel.appendLine(`> Executing: ${command}` + (options?.cwd ? ` in ${options.cwd}` : ""))
			const process = exec(command, options)
			process.stdout?.on("data", (data) => channel.append(data.toString()))
			process.stderr?.on("data", (data) => channel.append(data.toString()))
			process.on("close", (code) => {
				if (code === 0) {
					channel.appendLine(`> Command finished successfully.\n`)
					resolve()
				} else {
					const errorMsg = `> Command failed with exit code ${code}. Check output for details.`
					channel.appendLine(errorMsg)
					reject(new Error(errorMsg))
				}
			})
			process.on("error", (err) => {
				channel.appendLine(`> Failed to start command: ${err.message}`)
				reject(err)
			})
		})
	}

	public getActiveExampleRoots(): { [key: string]: string } {
		return this.activeExampleRoots
	}

	private async parseAmebaExamplesRecursively(sdkRoot: string): Promise<AmebaExample[]> {
		console.log("[Ameba SDK] Starting dynamic example parsing...")
		this.activeExampleRoots = {}
		const collectedExamples: AmebaExample[] = []

		// --- 階段一：探測並建立 activeExampleRoots 映射 (這部分邏輯不變) ---
		const logicalCategories = Object.keys(EXAMPLE_LOGICAL_SEARCH_PATHS)
		for (const category of logicalCategories) {
			for (const searchPath of EXAMPLE_LOGICAL_SEARCH_PATHS[category]) {
				const fullPath = path.join(sdkRoot, searchPath)
				if (await fileExistsAtPath(fullPath)) {
					this.activeExampleRoots[category] = searchPath
					console.log(`[Ameba SDK] Found active root for '${category}': ${searchPath}`)
					break
				}
			}
		}
		console.log("[Ameba SDK] Active example roots detected:", this.activeExampleRoots)

		// --- 階段二：掃描與收集 ---

		// [已修正] 遞迴輔助函式，增加了 'else' 來阻止過度遞迴
		const findExamples = async (currentDir: string, logicalPrefix: string, relativePathParts: string[]): Promise<void> => {
			// 檢查此目錄是否是範例的根目錄
			if (await fileExistsAtPath(path.join(currentDir, "CMakeLists.txt"))) {
				// 是範例，添加它，然後停止深入此路徑
				const pathParts = logicalPrefix ? [logicalPrefix, ...relativePathParts] : relativePathParts
				collectedExamples.push({
					name: relativePathParts[relativePathParts.length - 1],
					path: pathParts.join("/"),
					category: pathParts.slice(0, -1).join("/"),
				})
			} else {
				// 不是範例，則繼續掃描其子目錄
				try {
					const entries = await fs.readdir(currentDir, { withFileTypes: true })
					for (const entry of entries) {
						if (entry.isDirectory()) {
							// 繼續傳遞相同的 logicalPrefix
							await findExamples(path.join(currentDir, entry.name), logicalPrefix, [
								...relativePathParts,
								entry.name,
							])
						}
					}
				} catch (_error) {
					/* 忽略無法讀取的目錄 */
				}
			}
		}

		// [關鍵] 找出在舊版 SDK 中被 'example' 目錄包含的所有子目錄名稱
		const claimedSubDirs = new Set<string>()
		for (const category in this.activeExampleRoots) {
			const activePath = this.activeExampleRoots[category]
			// 檢查是否是 component/example 的直接子目錄
			if (activePath.startsWith("component/example/") && activePath.split("/").length === 3) {
				// e.g., 'component/example/audio' -> 'audio'
				const subDirName = activePath.split("/")[2]
				claimedSubDirs.add(subDirName)
			} else if (activePath.startsWith("example/") && activePath.split("/").length === 2) {
				// e.g., 'example/audio' -> 'audio'
				const subDirName = activePath.split("/")[1]
				claimedSubDirs.add(subDirName)
			}
		}

		// 根據探測結果執行掃描
		const scanTasks = Object.entries(this.activeExampleRoots).map(async ([category, activePath]) => {
			const examplesBasePath = path.join(sdkRoot, activePath)
			const prefixToUse = category === "example" ? "" : category

			// [關鍵修正] 不再直接遞迴，而是遍歷頂層目錄，讓 findExamples 處理遞迴
			try {
				const topLevelEntries = await fs.readdir(examplesBasePath, { withFileTypes: true })
				for (const entry of topLevelEntries) {
					if (!entry.isDirectory()) continue

					// 如果是 'example' 的通用掃描，則必須跳過已被其他分類「認領」的目錄
					if (category === "example" && claimedSubDirs.has(entry.name)) {
						console.log(`[Ameba SDK] Skipping '${entry.name}' in general scan as it's a dedicated category.`)
						continue
					}

					// 從這裡啟動遞迴掃描
					await findExamples(path.join(examplesBasePath, entry.name), prefixToUse, [entry.name])
				}
			} catch (_error) {
				/* 忽略無法讀取的目錄 */
			}
		})

		await Promise.all(scanTasks)

		// 使用 Set 去除可能由未知邊界情況產生的重複項，作為最後一道防線
		const uniqueExamples = Array.from(new Map(collectedExamples.map((e) => [e.path, e])).values())

		console.log(`[Ameba SDK] Found ${uniqueExamples.length} compatible examples.`)
		return uniqueExamples.sort((a, b) => a.path.localeCompare(b.path))
	}

	/**
	 * [備用方案] 從互動式 Shell 中異步獲取環境變數的值。
	 * 僅在非 Windows 平台上，當 process.env 中找不到變數時調用。
	 * @param varName 要獲取的環境變數名稱
	 * @returns {Promise<string | undefined>} 變數的值，如果獲取失敗則為 undefined。
	 */
	private getEnvVarFromInteractiveShell(varName: string): Promise<string | undefined> {
		// 此方法只適用於 Linux/macOS
		if (process.platform === "win32") {
			return Promise.resolve(undefined)
		}

		// 使用 'bash -i -c' 命令強制以互動模式啟動一個新的 Shell，
		// 這會使它載入 ~/.bashrc 文件。
		// 'echo -n' 用於打印變數，-n 參數可以防止輸出結尾的換行符。
		const command = `bash -i -c 'echo -n $${varName}'`

		return new Promise((resolve) => {
			// 在一個指定的 Shell 環境中執行命令，增加可靠性
			exec(command, { shell: "/bin/bash" }, (error, stdout, stderr) => {
				// 如果命令執行出錯 (例如 .bashrc 有語法錯誤)，或 stdout 為空字串，
				// 都代表獲取失敗。
				if (error || !stdout) {
					// 在日誌中記錄錯誤，方便除錯，但對外返回 undefined
					if (stderr) {
						console.warn(
							`[Ameba Env Fallback] Failed to get '${varName}' from interactive shell. Stderr: ${stderr.trim()}`,
						)
					}
					resolve(undefined)
				} else {
					// 成功獲取，stdout.trim() 清理可能的空白字符
					const value = stdout.trim()
					console.log(`[Ameba Env Fallback] Successfully got '${varName}=${value}' from interactive shell.`)
					resolve(value)
				}
			})
		})
	}
}
