import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { colors, fonts } from '../theme';

type Props = {
  values: number[];
  labels: string[]; // una etiqueta por barra ('' para no mostrar)
  height?: number;
  highlight?: number | null; // índice de la barra destacada
  average?: (number | null)[] | null; // marca de promedio por barra
  onPressBar?: (i: number) => void;
  showValues?: boolean;
  accessibilityLabel: string;
};

// Gráfico de barras simple, sin librerías (funciona igual en web y celular)
export function BarChart({ values, labels, height = 150, highlight = null, average = null, onPressBar, showValues = false, accessibilityLabel }: Props) {
  const max = Math.max(1, ...values, ...((average ?? []).filter((x) => x != null) as number[]));
  const gap = values.length > 40 ? 1 : values.length > 20 ? 2 : 4;

  return (
    <View accessible accessibilityLabel={accessibilityLabel}>
      <View style={[st.area, { height, gap }]}>
        {values.map((v, i) => {
          const h = (v / max) * 85; // 85% del alto: deja espacio para el número
          const avg = average?.[i];
          const bar = (
            <View style={st.col}>
              {showValues && v > 0 ? <Text style={st.value}>{v}</Text> : null}
              <View
                style={[
                  st.bar,
                  { height: `${Math.max(v > 0 ? 3 : 0, h)}%` },
                  i === highlight ? { backgroundColor: colors.accent } : v > 0 ? { backgroundColor: colors.accentSoft } : null,
                ]}
              />
              {avg != null && avg > 0 ? <View style={[st.avg, { bottom: `${(avg / max) * 85}%` }]} /> : null}
            </View>
          );
          return onPressBar ? (
            <Pressable key={i} style={{ flex: 1, height: '100%' }} onPress={() => onPressBar(i)} accessibilityRole="button" accessibilityLabel={`${labels[i] || i}: ${v}`}>
              {bar}
            </Pressable>
          ) : (
            <View key={i} style={{ flex: 1, height: '100%' }}>
              {bar}
            </View>
          );
        })}
      </View>
      <View style={[st.labels, { gap }]}>
        {labels.map((l, i) => (
          <View key={i} style={{ flex: 1, alignItems: 'center', overflow: 'visible' }}>
            {l ? (
              <Text style={st.label} numberOfLines={1}>
                {l}
              </Text>
            ) : null}
          </View>
        ))}
      </View>
    </View>
  );
}

const st = StyleSheet.create({
  area: { flexDirection: 'row', alignItems: 'flex-end', borderBottomWidth: 1, borderBottomColor: colors.borderStrong },
  col: { flex: 1, justifyContent: 'flex-end', alignItems: 'center' },
  bar: { width: '100%', borderTopLeftRadius: 3, borderTopRightRadius: 3, backgroundColor: colors.border },
  value: { fontFamily: fonts.number, fontSize: 11, color: colors.muted, marginBottom: 2 },
  avg: { position: 'absolute', left: 0, right: 0, height: 2, backgroundColor: colors.text, opacity: 0.7 },
  labels: { flexDirection: 'row', marginTop: 4 },
  label: { fontFamily: fonts.regular, fontSize: 10, color: colors.muted, width: 40, textAlign: 'center' },
});
