import { Empty, EmptyRequest } from "@shared/proto/cline/common"
import * as cp from "child_process"
import * as path from "path"
import * as vscode from "vscode"
import { HostProvider } from "@/hosts/host-provider"
import { ShowMessageType } from "@/shared/proto/host/window"
import type { Controller } from "../index"
import { amebaTerminalCheck } from "./amebaTerminalCheck"

const CoreConfigs: { [IcName: string]: string[] } = {
	amebasmart: ["KM4", "KM0", "CA32"],
	amebadplus: ["KM4", "KM0"],
	amebalite: ["KM4", "KR4"],
	amebagreen2: ["KM4TZ", "KM4NS"],
	amebad: ["KM4", "KM0"],
}
/**
 * Check Python script arg support
 * @param scriptPath
 * @param argName
 * @param envValid
 */
function checkMonitorArgSupport(scriptPath: string, argName: string, envValid: boolean | undefined): Promise<boolean> {
	return new Promise((resolve) => {
		const workDir = path.dirname(scriptPath)
		const fileName = path.basename(scriptPath)

		const command = envValid ? `"python" "${fileName}" monitor --help` : `"python" "${fileName}" --help`
		const sdkRoot = envValid ? workDir : path.dirname(workDir)

		console.log(`[amebaMonitor] Directory: ${workDir}`)
		console.log(`[amebaMonitor] Executing: ${command}`)

		cp.exec(command, { cwd: workDir, env: { ...process.env, AMEBA_SDK: sdkRoot } }, (error, stdout, stderr) => {
			if (error) {
				console.error(`[amebaMonitor] Error: ${error.message}`)
			}
			const output = (stdout + stderr).toLowerCase()
			const targetArg = argName.toLowerCase()

			if (output.includes(`--${targetArg}`)) {
				resolve(true)
			} else {
				resolve(false)
			}
		})
	})
}

export async function amebaMonitor(controller: Controller, _request: EmptyRequest): Promise<Empty> {
	try {
		// 1. Get the SDK root and selected IC and serial port dynamically from the controller.
		const sdkRoot = await controller.getAmebaSdkRoot()
		const icSelection = await controller.getAmebaIcSelection()
		const socSelection = await controller.getAmebaSocSelection()
		const serialPort = await controller.getSelectedAmebaSerialPort()

		// *** NEW: Get monitor configuration from settings ***
		const amebaConfig = vscode.workspace.getConfiguration("ameba")
		const resetBoard = amebaConfig.get<boolean>("monitor.resetBoard") ?? true
		const enableLog = amebaConfig.get<boolean>("monitor.enableLog") ?? false
		const logDirectory = amebaConfig.get<string>("monitor.logDirectory")

		// 2.1 Check if the SDK path is available.
		if (!sdkRoot) {
			HostProvider.window.showMessage({
				type: ShowMessageType.ERROR,
				message: "Ameba SDK root directory not configured. Please open an Ameba SDK project",
			})
			return Empty.create({})
		}

		// 2.2 Check if ameba IC is selected.
		if (!icSelection || !socSelection) {
			HostProvider.window.showMessage({
				type: ShowMessageType.ERROR,
				message: "Ameba IC not selected. Please select Ameba IC",
			})
			return Empty.create({})
		}

		// 2.3 Check if Serial Port is selected
		if (!serialPort) {
			HostProvider.window.showMessage({
				type: ShowMessageType.ERROR,
				message: "Serial Port not selected.",
			})
			return Empty.create({})
		}

		// 3. Construct the build directory path dynamically based on the IC selection.
		// Example: if icSelection is "amebalite", this becomes "amebalite_gcc_project"
		const envValid = await controller.getAmebaEnvValid(sdkRoot)
		const monitorProjectDir = path.join(sdkRoot, `${icSelection}_gcc_project`)
		const monitorDir = envValid ? sdkRoot : monitorProjectDir
		const monitorCheckDir = envValid ? path.join(sdkRoot, `build_${socSelection}`) : monitorProjectDir

		const isSafeToProceed = await amebaTerminalCheck(monitorCheckDir)
		if (!isSafeToProceed) {
			return Empty.create({})
		}

		// 4. Define the build command.
		const effectivePort = serialPort.isRemote ? path.basename(serialPort.path) : serialPort.path

		let baudrate: string
		if (icSelection === "amebad") {
			baudrate = "-b 115200"
		} else {
			baudrate = "-b 1500000"
		}

		const commandParts: string[] = ["python"]

		if (envValid) {
			commandParts.push("ameba.py", "monitor")
		} else {
			commandParts.push("monitor.py")
		}

		commandParts.push(baudrate, "--port", effectivePort)

		if (resetBoard) {
			commandParts.push("-reset")
		}

		if (enableLog) {
			commandParts.push("--log")
			// Only add --log-dir if a directory is specified in the settings.
			if (logDirectory && logDirectory.trim() !== "") {
				commandParts.push("--log-dir", logDirectory.trim())
			}
		}

		if (serialPort.isRemote) {
			const remoteHost = serialPort.host
			commandParts.push("--remote-server", remoteHost)
			if (serialPort.pw) {
				commandParts.push("--remote-password", serialPort.pw)
			}
		}

		const checkScript = envValid ? `${path.join(monitorDir, "ameba.py")}` : `${path.join(monitorDir, "monitor.py")}`
		const isLogAGGSupported = await checkMonitorArgSupport(checkScript, "logAGG", envValid)
		if (isLogAGGSupported) {
			commandParts.push("--logAGG")
			commandParts.push(...CoreConfigs[icSelection])
		}

		const monitorCommand = commandParts.join(" ")

		// 5. Get a dedicated terminal for Ameba tasks.
		const terminalManager = controller.amebaTerminalManager
		const terminalInfo = await terminalManager.getOrCreateAmebaTerminal(sdkRoot, envValid)
		if (!terminalInfo) {
			HostProvider.window.showMessage({ type: ShowMessageType.ERROR, message: "Failed to create Ameba terminal." })
			return Empty.create({})
		}

		// 6. Show the terminal and execute the commands.
		terminalInfo.terminal.show()
		terminalInfo.terminal.sendText(`cd "${monitorDir}"`, true)
		console.log(`amebaMonitor to terminal: cd "${monitorDir}"`)
		terminalInfo.terminal.sendText(monitorCommand, true)
		console.log(`amebaMonitor to terminal: ${monitorCommand}`)

		return Empty.create({})
	} catch (error) {
		console.error("Failed to execute amebaMonitor command:", error)
		const errorMessage = error instanceof Error ? error.message : String(error)
		HostProvider.window.showMessage({
			type: ShowMessageType.ERROR,
			message: `An error occurred during the monitor process: ${errorMessage}`,
		})
		return Empty.create({})
	}
}
