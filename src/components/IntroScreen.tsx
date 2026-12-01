import React, { useEffect, useRef, useState } from 'react';
import { Image, Pressable, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import Svg, { Circle, Ellipse, Path } from 'react-native-svg';
import { colors, fonts } from '../theme';

// Pantalla de inicio: el símbolo de GYM BROS se dibuja, aparece el logo completo,
// la versión y la firma "Por Patricio Apps" con un patito. Tocar la pantalla la salta.

const VERSION = 'VERSIÓN 1.0 BETA';
const TOTAL = 3900; // ms hasta que termina la intro
const FADE_OUT = 450;

// Líneas del logo, medidas sobre la imagen original (1744 × 1668 px)
const OUTER = 'M364 300 L165 300 L884 1405 L1604 300 L1405 300'; // barra superior + V exterior
const OUTER_LEN = 3040;
const INNER = 'M300 662 L886 1545 L1469 662'; // V interior
const INNER_LEN = 2125;

const clamp = (x: number) => Math.max(0, Math.min(1, x));
const ease = (x: number) => 1 - Math.pow(1 - clamp(x), 3); // desacelera al final
const phase = (t: number, start: number, dur: number) => ease((t - start) / dur);

function Duck({ t }: { t: number }) {
  const bob = Math.sin(t / 160) * 1.5; // el patito se balancea
  return (
    <View style={{ transform: [{ translateY: bob }, { rotate: `${Math.sin(t / 220) * 6}deg` }] }}>
      <Svg width={30} height={26} viewBox="0 0 32 28" accessibilityLabel="Patito">
        <Path d="M3 17 C3 12 8 11 13 13 C15 10 17 9 20 9 L26 17 C26 23 21 26 14 26 C7 26 3 23 3 17 Z" fill="#F5C542" />
        <Circle cx={21} cy={9} r={6} fill="#F5C542" />
        <Path d="M26 9.5 L31 11 L26 12.5 Z" fill={colors.accent} />
        <Circle cx={22.5} cy={7.5} r={1.2} fill={colors.bg} />
        <Path d="M8 18 C11 21 15 21 18 18" stroke="#D9A82E" strokeWidth={1.6} fill="none" strokeLinecap="round" />
      </Svg>
    </View>
  );
}

export function IntroScreen({ onFinish }: { onFinish: () => void }) {
  const { width } = useWindowDimensions();
  const [t, setT] = useState(0);
  const done = useRef(false);
  const start = useRef<number | null>(null);

  useEffect(() => {
    let frame = 0;
    const tick = (now: number) => {
      if (start.current == null) start.current = now;
      const elapsed = now - start.current;
      setT(elapsed);
      if (elapsed >= TOTAL + FADE_OUT) {
        if (!done.current) {
          done.current = true;
          onFinish();
        }
        return;
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [onFinish]);

  const skip = () => {
    if (start.current != null && t < TOTAL) start.current -= TOTAL - t; // salta al final
  };

  const w = Math.min(width * 0.78, 320);
  const h = (w * 1668) / 1744;

  const drawOuter = phase(t, 150, 1300);
  const drawInner = phase(t, 650, 1100);
  const reveal = phase(t, 1300, 1100); // la imagen completa aparece de arriba hacia abajo
  const lines = 1 - phase(t, 2300, 400); // las líneas dibujadas se desvanecen bajo el logo
  const glow = phase(t, 2200, 600);
  const text1 = phase(t, 2400, 500);
  const text2 = phase(t, 2750, 500);
  const out = 1 - phase(t, TOTAL, FADE_OUT);

  return (
    <Pressable style={[StyleSheet.absoluteFill, st.wrap, { opacity: out }]} onPress={skip} accessibilityLabel="Toca para entrar">
      <View style={{ width: w, height: h }}>
        {/* Resplandor naranjo suave cuando el logo termina */}
        <View
          style={[
            StyleSheet.absoluteFill,
            {
              borderRadius: w / 2,
              opacity: glow * 0.9,
              shadowColor: colors.accent,
              shadowOpacity: 0.55,
              shadowRadius: 50,
              shadowOffset: { width: 0, height: 0 },
            },
          ]}
        />
        {/* 1) Las líneas del símbolo se dibujan */}
        <Svg width={w} height={h} viewBox="0 0 1744 1668" style={[StyleSheet.absoluteFill, { opacity: lines }]}>
          <Path
            d={OUTER}
            stroke={colors.text}
            strokeWidth={36}
            fill="none"
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeDasharray={`${OUTER_LEN} ${OUTER_LEN}`}
            strokeDashoffset={OUTER_LEN * (1 - drawOuter)}
          />
          <Path
            d={INNER}
            stroke={colors.accent}
            strokeWidth={17}
            fill="none"
            strokeLinecap="round"
            strokeDasharray={`${INNER_LEN} ${INNER_LEN}`}
            strokeDashoffset={INNER_LEN * (1 - drawInner)}
          />
        </Svg>
        {/* 2) El logo completo se revela de arriba hacia abajo */}
        <View style={{ position: 'absolute', top: 0, left: 0, width: w, height: h * reveal, overflow: 'hidden' }}>
          <Image source={require('../../assets/logo-full.png')} style={{ width: w, height: h }} accessibilityLabel="Logo GYM BROS" />
        </View>
      </View>

      <View style={{ alignItems: 'center', gap: 14, marginTop: 34 }}>
        <Text style={[st.version, { opacity: text1, transform: [{ translateY: (1 - text1) * 10 }] }]}>{VERSION}</Text>
        <View style={[st.signature, { opacity: text2, transform: [{ translateY: (1 - text2) * 10 }] }]}>
          <Text style={st.by}>
            Por <Text style={st.brand}>Patricio Apps</Text>
          </Text>
          <Duck t={t} />
        </View>
      </View>

      <Text style={[st.skip, { opacity: text2 * 0.7 }]}>Toca para entrar</Text>
    </Pressable>
  );
}

const st = StyleSheet.create({
  wrap: { backgroundColor: colors.bg, alignItems: 'center', justifyContent: 'center', zIndex: 100 },
  version: { fontFamily: fonts.semibold, fontSize: 12, letterSpacing: 3, color: colors.accent },
  signature: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  by: { fontFamily: fonts.regular, fontSize: 14, color: colors.muted },
  brand: { fontFamily: fonts.semibold, color: colors.text },
  skip: { position: 'absolute', bottom: 40, fontFamily: fonts.regular, fontSize: 11, color: colors.dim },
});
