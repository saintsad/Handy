package com.saintsad.handymobile

import android.media.AudioManager
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.ui.graphics.Color
import com.saintsad.handymobile.ui.HandyMobileApp

private val DarkScheme = darkColorScheme(
    primary = Color(0xFF6EA8FE),
    onPrimary = Color(0xFF07111F),
    secondary = Color(0xFF4ADE80),
    onSecondary = Color(0xFF052010),
    background = Color(0xFF0B0F17),
    surface = Color(0xFF131A26),
    surfaceVariant = Color(0xFF192232),
    onBackground = Color(0xFFE6EDF7),
    onSurface = Color(0xFFE6EDF7),
    onSurfaceVariant = Color(0xFF93A4BD)
)

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        volumeControlStream = AudioManager.STREAM_MUSIC
        enableEdgeToEdge()
        setContent {
            MaterialTheme(colorScheme = DarkScheme) {
                HandyMobileApp()
            }
        }
    }
}
