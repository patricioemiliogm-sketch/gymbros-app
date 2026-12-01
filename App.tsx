import { BarlowCondensed_700Bold } from '@expo-google-fonts/barlow-condensed';
import { Inter_400Regular, Inter_500Medium, Inter_600SemiBold, Inter_700Bold } from '@expo-google-fonts/inter';
import { SairaStencilOne_400Regular } from '@expo-google-fonts/saira-stencil-one';
import { useFonts } from 'expo-font';
import { StatusBar } from 'expo-status-bar';
import React, { useCallback, useState } from 'react';
import { View } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { IntroScreen } from './src/components/IntroScreen';
import { Loading } from './src/components/ui';
import { AuthProvider } from './src/context/AuthContext';
import RootNavigator from './src/navigation/RootNavigator';

export default function App() {
  const [fontsLoaded] = useFonts({
    SairaStencilOne_400Regular,
    BarlowCondensed_700Bold,
    Inter_400Regular,
    Inter_500Medium,
    Inter_600SemiBold,
    Inter_700Bold,
  });

  // La intro se muestra cada vez que se abre la app; mientras tanto la app carga por detrás
  const [intro, setIntro] = useState(true);
  const endIntro = useCallback(() => setIntro(false), []);

  return (
    <SafeAreaProvider>
      <StatusBar style="light" />
      <View style={{ flex: 1, backgroundColor: '#0B0B0B' }}>
        {fontsLoaded ? (
          <AuthProvider>
            <RootNavigator />
          </AuthProvider>
        ) : (
          <Loading />
        )}
        {fontsLoaded && intro ? <IntroScreen onFinish={endIntro} /> : null}
      </View>
    </SafeAreaProvider>
  );
}
