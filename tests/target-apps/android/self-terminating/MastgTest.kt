package org.owasp.mastestapp

import android.app.Application
import android.content.Context
import kotlin.system.exitProcess

object SelfCheck {
    fun isTampered(): Boolean = true
}

class SelfTerminatingApplication : Application() {
    companion object {
        init {
            // Its constructor ends the app with kill().
            System.loadLibrary("selfCheck")
        }
    }

    override fun onCreate() {
        super.onCreate()
        if (SelfCheck.isTampered()) {
            // Not Process.killProcess(), which ends in libc's kill() like the check of the library.
            exitProcess(1)
        }
    }
}

class MastgTest(private val context: Context) {
    fun mastgTest(): String {
        val r = DemoResults("self-terminating")
        r.add(Status.PASS, "The app survived its checks.")
        return r.toJson()
    }
}
